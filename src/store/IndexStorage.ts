// Index persistence in a device-local directory (SPEC §4.3–§4.5). Uses Node fs only.

import { createHash } from "crypto";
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
  /**
   * The model's output for a fixed text when the index was created (first components only).
   * Optional, so version 0.1.0 still reads the manifest (SPEC §4.3).
   */
  probe?: number[];
}

export const INDEX_FILES = ["manifest.json", "files.json", "chunks.json", "vectors.f32"] as const;
const LOCK_FILE = "lock";
/** Indexes kept for models that are not in use (SPEC §4.6). Version 0.1.0 ignores it. */
export const SAVED_DIR = "saved";
const INCOMING = ".incoming";
const OUTGOING = ".outgoing";
/** Files that move with an index besides manifest.json, including an unfinished rebuild's backup. */
const MOVED_FILES = [...INDEX_FILES.filter((f) => f !== "manifest.json"), ...INDEX_FILES.map((f) => `${f}.bak`)];
/** The index files in the order a save puts them in place: manifest.json last. */
const SAVE_ORDER = [...INDEX_FILES.filter((f) => f !== "manifest.json"), "manifest.json"] as const;
/** A save writes all files here first; a half-written one is thrown away. */
const SAVE_STAGING = ".save-staging";
/** Renamed from SAVE_STAGING once every file is written; its files are then moved into place. */
const SAVE_COMMIT = ".save-commit";

/** Directory name under saved/ for the index of one provider and model. */
export function savedIndexKey(provider: string, modelId: string): string {
  return `${provider}-${createHash("sha256").update(`${provider}\n${modelId}`, "utf8").digest("hex").slice(0, 16)}`;
}

export interface SavedIndex {
  key: string;
  manifest: IndexManifest;
  bytes: number;
}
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

/** Move the named files that exist from one directory to another, replacing the targets. */
async function moveFiles(from: string, to: string, names: readonly string[]): Promise<void> {
  for (const name of names) {
    const src = path.join(from, name);
    if (!(await exists(src))) continue;
    await fs.rm(path.join(to, name), { force: true });
    await renameWithRetry(src, path.join(to, name));
  }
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
    return exists(await this.source("manifest.json"));
  }

  async readManifest(): Promise<IndexManifest | null> {
    if (!(await this.hasIndex())) return null;
    try {
      return JSON.parse(await fs.readFile(await this.source("manifest.json"), "utf8")) as IndexManifest;
    } catch (e) {
      throw new CorruptIndexError(`manifest.json: ${(e as Error).message}`);
    }
  }

  /**
   * Where a file of the index is read from: a committed save that was not fully moved into
   * place still holds the newest copy of the files it has left.
   */
  async source(name: string): Promise<string> {
    const committed = path.join(this.file(SAVE_COMMIT), name);
    return (await exists(committed)) ? committed : this.file(name);
  }

  /** Load the index. Throws CorruptIndexError on any inconsistency. Returns null if absent. */
  async load(): Promise<LoadedIndex | null> {
    const manifest = await this.readManifest();
    if (!manifest) return null;
    if (manifest.formatVersion !== 1) throw new CorruptIndexError(`unsupported formatVersion ${String((manifest as { formatVersion: unknown }).formatVersion)}`);
    const readJson = async <T>(name: string): Promise<T> => {
      try {
        return JSON.parse(await fs.readFile(await this.source(name), "utf8")) as T;
      } catch (e) {
        throw new CorruptIndexError(`${name}: ${(e as Error).message}`);
      }
    };
    const files = await readJson<Record<string, FileRecord>>("files.json");
    const chunks = await readJson<{ nextId: number; chunks: Record<string, ChunkRecord> }>("chunks.json");
    let buf: Buffer;
    try {
      buf = await fs.readFile(await this.source("vectors.f32"));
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

  /**
   * Persist the store. Compacts first if too many free slots (SPEC §4.4).
   * The four files must change together (a vectors.f32 that does not match manifest.json is a
   * corrupt index), so they are written to a staging directory, which is renamed in one step
   * to mark the save complete before the files are moved into place. If the process stops
   * mid-way, recoverSave() either drops the unfinished save or finishes moving the complete one.
   */
  async save(manifest: Omit<IndexManifest, "slotCount" | "liveCount" | "updatedAt">, store: VectorStore): Promise<IndexManifest> {
    await this.ensureDir();
    await this.recoverSave();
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
    const staging = this.file(SAVE_STAGING);
    await fs.rm(staging, { recursive: true, force: true });
    await fs.mkdir(staging);
    await fs.writeFile(path.join(staging, "vectors.f32"), vecBytes);
    await fs.writeFile(path.join(staging, "chunks.json"), chunks);
    await fs.writeFile(path.join(staging, "files.json"), files);
    await fs.writeFile(path.join(staging, "manifest.json"), JSON.stringify(full, null, 2));
    await renameWithRetry(staging, this.file(SAVE_COMMIT));
    await this.finishSave();
    return full;
  }

  private async finishSave(): Promise<void> {
    const commit = this.file(SAVE_COMMIT);
    await moveFiles(commit, this.dir, SAVE_ORDER);
    await fs.rm(commit, { recursive: true, force: true });
  }

  /**
   * Complete or drop a save that was interrupted (e.g. Obsidian quit while writing): a save
   * whose files were all written is moved into place, one still being written is deleted.
   */
  async recoverSave(): Promise<void> {
    if (await exists(this.file(SAVE_COMMIT))) await this.finishSave();
    await fs.rm(this.file(SAVE_STAGING), { recursive: true, force: true });
  }

  /** Rename index files to *.corrupt-<timestamp>. */
  async quarantine(): Promise<void> {
    const ts = Date.now();
    await this.recoverSave().catch(() => undefined);
    for (const name of [...INDEX_FILES, SAVE_COMMIT]) {
      const f = this.file(name);
      if (await exists(f)) await renameWithRetry(f, `${f}.corrupt-${ts}`).catch(() => undefined);
    }
  }

  /** Move the current index to *.bak (used by a full rebuild). */
  async backup(): Promise<void> {
    await this.recoverSave();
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

  // ---- indexes kept for other models (SPEC §4.6) --------------------------------------

  savedRoot(): string {
    return path.join(this.dir, SAVED_DIR);
  }

  private savedPath(key: string): string {
    return path.join(this.savedRoot(), key);
  }

  async readSavedManifest(key: string): Promise<IndexManifest | null> {
    try {
      return JSON.parse(await fs.readFile(path.join(this.savedPath(key), "manifest.json"), "utf8")) as IndexManifest;
    } catch {
      return null;
    }
  }

  /**
   * Move the active index (with the backup of an unfinished rebuild) to saved/<key>, replacing
   * what was kept there. manifest.json moves first, so the active slot stops looking like an
   * index before anything else changes.
   */
  async stash(key: string): Promise<void> {
    await this.recoverSave();
    const tmp = path.join(this.savedRoot(), `.${key}${INCOMING}`);
    await fs.rm(tmp, { recursive: true, force: true });
    await fs.mkdir(tmp, { recursive: true });
    await moveFiles(this.dir, tmp, ["manifest.json", ...MOVED_FILES]);
    await this.finishStash(tmp, key);
  }

  private async finishStash(tmp: string, key: string): Promise<void> {
    await fs.rm(this.savedPath(key), { recursive: true, force: true });
    await renameWithRetry(tmp, this.savedPath(key));
  }

  /** Move saved/<key> into the active slot. manifest.json moves last, once the rest is in place. */
  async restore(key: string): Promise<void> {
    await this.recoverSave();
    const out = path.join(this.savedRoot(), `.${key}${OUTGOING}`);
    await fs.rm(out, { recursive: true, force: true });
    await renameWithRetry(this.savedPath(key), out);
    await this.finishRestore(out);
  }

  private async finishRestore(out: string): Promise<void> {
    await moveFiles(out, this.dir, [...MOVED_FILES, "manifest.json"]);
    await fs.rm(out, { recursive: true, force: true });
  }

  /** Complete or undo a stash or restore that was interrupted (e.g. Obsidian quit mid-way). */
  async recoverSwap(): Promise<void> {
    let names: string[];
    try {
      names = await fs.readdir(this.savedRoot());
    } catch {
      return;
    }
    // A swap stashes before it restores, so finish the stash first.
    for (const n of names.filter((x) => x.startsWith(".") && x.endsWith(INCOMING))) {
      const tmp = path.join(this.savedRoot(), n);
      if (!(await this.hasIndex()) && (await exists(path.join(tmp, "manifest.json")))) {
        await moveFiles(this.dir, tmp, MOVED_FILES);
        await this.finishStash(tmp, n.slice(1, -INCOMING.length));
      } else {
        // Nothing was moved yet, or the active index was written back after a failure.
        await fs.rm(tmp, { recursive: true, force: true });
      }
    }
    for (const n of names.filter((x) => x.startsWith(".") && x.endsWith(OUTGOING))) {
      const out = path.join(this.savedRoot(), n);
      if (await this.hasIndex()) await fs.rm(out, { recursive: true, force: true });
      else await this.finishRestore(out);
    }
  }

  async listSaved(): Promise<SavedIndex[]> {
    let names: string[];
    try {
      names = await fs.readdir(this.savedRoot());
    } catch {
      return [];
    }
    const out: SavedIndex[] = [];
    for (const key of names) {
      if (key.startsWith(".")) continue;
      const manifest = await this.readSavedManifest(key);
      if (!manifest) continue;
      let bytes = 0;
      for (const f of await fs.readdir(this.savedPath(key)).catch(() => [] as string[])) {
        bytes += await fs.stat(path.join(this.savedPath(key), f)).then((s) => s.size, () => 0);
      }
      out.push({ key, manifest, bytes });
    }
    return out.sort((a, b) => b.manifest.updatedAt.localeCompare(a.manifest.updatedAt));
  }

  async deleteSaved(key: string): Promise<void> {
    await fs.rm(this.savedPath(key), { recursive: true, force: true });
  }

  /** Keep the `max` most recently updated saved indexes. */
  async pruneSaved(max: number): Promise<void> {
    for (const s of (await this.listSaved()).slice(max)) await this.deleteSaved(s.key);
  }

  /** Remove all index files (keeps the directory and the lock). */
  async clear(): Promise<void> {
    for (const name of [SAVE_STAGING, SAVE_COMMIT]) await fs.rm(this.file(name), { recursive: true, force: true });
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
      const m = await new IndexStorage(path.join(vaultsDir, key)).readManifest();
      if (m && m.vaultName === vaultName) out.push({ key, manifest: m });
    } catch {
      /* not an index */
    }
  }
  return out;
}
