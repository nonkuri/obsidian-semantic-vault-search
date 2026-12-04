// Index persistence in a device-local directory (SPEC §4.3–§4.5). Uses Node fs only.

import { promises as fs } from "fs";
import * as path from "path";
import { CorruptIndexError, VectorStore, type ChunkRecord, type FileRecord } from "./VectorStore";

export interface IndexManifest {
  formatVersion: 1;
  vaultName: string;
  vaultBasePath: string;
  provider: string;
  modelId: string;
  dimensions: number;
  chunkerVersion: number;
  chunkerParams: { maxChars: number; overlapChars: number; minChars: number; includeFrontmatter: boolean; includeTitle: boolean };
  createdAt: string;
  updatedAt: string;
  slotCount: number;
  liveCount: number;
}

export const INDEX_FILES = ["manifest.json", "files.json", "chunks.json", "vectors.f32"] as const;
const LOCK_FILE = "lock";
export const LOCK_TTL_MS = 10 * 60 * 1000;

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function renameWithRetry(from: string, to: string): Promise<void> {
  let last: unknown;
  for (let i = 0; i < 5; i++) {
    try {
      await fs.rename(from, to);
      return;
    } catch (e) {
      last = e;
      // Windows: antivirus / indexers can hold the target briefly (EPERM/EBUSY/EACCES).
      await new Promise((r) => window.setTimeout(r, 50 * (i + 1)));
    }
  }
  throw last;
}

/** Write to a temporary file in the same directory, then rename over the target. */
export async function atomicWrite(file: string, data: string | Uint8Array): Promise<void> {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  try {
    await fs.writeFile(tmp, data);
    await renameWithRetry(tmp, file);
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    throw e;
  }
}

export interface LoadedIndex {
  manifest: IndexManifest;
  store: VectorStore;
}

export class IndexStorage {
  constructor(readonly dir: string) {}

  file(name: string): string {
    return path.join(this.dir, name);
  }

  async ensureDir(): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true });
  }

  async hasIndex(): Promise<boolean> {
    return exists(this.file("manifest.json"));
  }

  async readManifest(): Promise<IndexManifest | null> {
    if (!(await this.hasIndex())) return null;
    try {
      return JSON.parse(await fs.readFile(this.file("manifest.json"), "utf8")) as IndexManifest;
    } catch (e) {
      throw new CorruptIndexError(`manifest.json: ${(e as Error).message}`);
    }
  }

  /** Load the index. Throws CorruptIndexError on any inconsistency. Returns null if absent. */
  async load(): Promise<LoadedIndex | null> {
    const manifest = await this.readManifest();
    if (!manifest) return null;
    if (manifest.formatVersion !== 1) throw new CorruptIndexError(`unsupported formatVersion ${String((manifest as { formatVersion: unknown }).formatVersion)}`);
    const readJson = async <T>(name: string): Promise<T> => {
      try {
        return JSON.parse(await fs.readFile(this.file(name), "utf8")) as T;
      } catch (e) {
        throw new CorruptIndexError(`${name}: ${(e as Error).message}`);
      }
    };
    const files = await readJson<Record<string, FileRecord>>("files.json");
    const chunks = await readJson<{ nextId: number; chunks: Record<string, ChunkRecord> }>("chunks.json");
    let buf: Buffer;
    try {
      buf = await fs.readFile(this.file("vectors.f32"));
    } catch (e) {
      throw new CorruptIndexError(`vectors.f32: ${(e as Error).message}`);
    }
    const expected = manifest.slotCount * manifest.dimensions * 4;
    if (buf.byteLength !== expected) {
      throw new CorruptIndexError(`vectors.f32 is ${buf.byteLength} bytes, expected ${expected}`);
    }
    // Copy into an aligned buffer (Buffer may share a pool with an unaligned offset).
    const vectors = new Float32Array(manifest.slotCount * manifest.dimensions);
    new Uint8Array(vectors.buffer).set(buf);
    const store = VectorStore.deserialize(manifest.dimensions, {
      files,
      chunks,
      vectors,
      slotCount: manifest.slotCount,
      liveCount: manifest.liveCount,
    });
    return { manifest, store };
  }

  /** Persist the store. Compacts first if too many free slots (SPEC §4.4). */
  async save(manifest: Omit<IndexManifest, "slotCount" | "liveCount" | "updatedAt">, store: VectorStore): Promise<IndexManifest> {
    await this.ensureDir();
    if (store.needsCompaction()) store.compact();
    const s = store.serialize();
    const full: IndexManifest = {
      ...manifest,
      dimensions: store.dim,
      updatedAt: new Date().toISOString(),
      slotCount: s.slotCount,
      liveCount: s.liveCount,
    };
    // Records are mutable. Snapshot their JSON before the first asynchronous write.
    const chunks = JSON.stringify(s.chunks);
    const files = JSON.stringify(s.files);
    const vecBytes = Buffer.from(s.vectors.buffer, s.vectors.byteOffset, s.vectors.byteLength);
    await atomicWrite(this.file("vectors.f32"), vecBytes);
    await atomicWrite(this.file("chunks.json"), chunks);
    await atomicWrite(this.file("files.json"), files);
    await atomicWrite(this.file("manifest.json"), JSON.stringify(full, null, 2));
    return full;
  }

  /** Rename index files to *.corrupt-<timestamp>. */
  async quarantine(): Promise<void> {
    const ts = Date.now();
    for (const name of INDEX_FILES) {
      const f = this.file(name);
      if (await exists(f)) await renameWithRetry(f, `${f}.corrupt-${ts}`).catch(() => undefined);
    }
  }

  /** Move the current index to *.bak (used by a full rebuild). */
  async backup(): Promise<void> {
    for (const name of INDEX_FILES) {
      const f = this.file(name);
      if (await exists(f)) {
        await fs.rm(`${f}.bak`, { force: true });
        await renameWithRetry(f, `${f}.bak`);
      }
    }
  }

  async deleteBackup(): Promise<void> {
    for (const name of INDEX_FILES) await fs.rm(this.file(`${name}.bak`), { force: true });
  }

  async hasBackup(): Promise<boolean> {
    return exists(this.file("manifest.json.bak"));
  }

  /** Remove all index files (keeps the directory and the lock). */
  async clear(): Promise<void> {
    for (const name of INDEX_FILES) await fs.rm(this.file(name), { force: true });
  }

  /** Total size in bytes of the index files. */
  async sizeBytes(): Promise<number> {
    let total = 0;
    for (const name of INDEX_FILES) {
      try {
        total += (await fs.stat(this.file(name))).size;
      } catch {
        /* missing */
      }
    }
    return total;
  }

  // ---- lock (SPEC §4.4) ---------------------------------------------------------------

  /**
   * Try to take the lock. Returns false if another live process holds a fresh lock,
   * in which case the caller should run read-only.
   */
  async acquireLock(pid = process.pid, now = Date.now(), isAlive = pidAlive): Promise<boolean> {
    await this.ensureDir();
    const f = this.file(LOCK_FILE);
    try {
      const raw = JSON.parse(await fs.readFile(f, "utf8")) as { pid: number; ts: number };
      if (raw.pid !== pid && now - raw.ts < LOCK_TTL_MS && isAlive(raw.pid)) return false;
    } catch {
      /* no lock or unreadable lock: take it */
    }
    await atomicWrite(f, JSON.stringify({ pid, ts: now }));
    return true;
  }

  async refreshLock(pid = process.pid): Promise<void> {
    await atomicWrite(this.file(LOCK_FILE), JSON.stringify({ pid, ts: Date.now() }));
  }

  async releaseLock(pid = process.pid): Promise<void> {
    const f = this.file(LOCK_FILE);
    try {
      const raw = JSON.parse(await fs.readFile(f, "utf8")) as { pid: number };
      if (raw.pid === pid) await fs.rm(f, { force: true });
    } catch {
      /* ignore */
    }
  }
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM means the process exists but we may not signal it.
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Scan INDEX_ROOT/vaults for other indexes of a vault with the same name (SPEC §4.2). */
export async function findIndexesForVaultName(vaultsDir: string, vaultName: string, excludeKey: string): Promise<{ key: string; manifest: IndexManifest }[]> {
  const out: { key: string; manifest: IndexManifest }[] = [];
  let entries: string[] = [];
  try {
    entries = await fs.readdir(vaultsDir);
  } catch {
    return out;
  }
  for (const key of entries) {
    if (key === excludeKey) continue;
    try {
      const m = JSON.parse(await fs.readFile(path.join(vaultsDir, key, "manifest.json"), "utf8")) as IndexManifest;
      if (m.vaultName === vaultName) out.push({ key, manifest: m });
    } catch {
      /* not an index */
    }
  }
  return out;
}
