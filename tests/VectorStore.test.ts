import { mkdtemp, rm, truncate, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { IndexStorage, type IndexManifest } from "../src/store/IndexStorage";
import { CorruptIndexError, l2normalize, VectorStore, type NewChunk } from "../src/store/VectorStore";
import { search } from "../src/search/SearchEngine";

const DIM = 8;
const vec = (seed: number) => l2normalize(Float32Array.from({ length: DIM }, (_, i) => Math.sin(seed * 7.13 + i * 1.7)));
const meta = (path: string, i = 0): NewChunk => ({ path, headingPath: [`h${i}`], startLine: i, endLine: i, preview: `p${i}` });
const allScope = { rules: { "": "include" as const } };

function fill(store: VectorStore, files: number, perFile: number) {
  for (let f = 0; f < files; f++) {
    const path = `dir${f % 3}/note${f}.md`;
    store.setFile(
      { path, mtime: f, size: 10, hash: `h${f}`, status: "indexed", indexedAt: 1 },
      Array.from({ length: perFile }, (_, i) => meta(path, i)),
      Array.from({ length: perFile }, (_, i) => vec(f * 100 + i)),
    );
  }
}

const manifestBase = (): Omit<IndexManifest, "slotCount" | "liveCount" | "updatedAt"> => ({
  formatVersion: 1,
  vaultName: "v",
  vaultBasePath: "/v",
  provider: "test",
  modelId: "m",
  dimensions: DIM,
  chunkerVersion: 1,
  chunkerParams: { maxChars: 800, overlapChars: 100, minChars: 20, includeFrontmatter: true, includeTitle: true },
  createdAt: new Date().toISOString(),
});

describe("VectorStore", () => {
  it("adds, removes and reuses free slots", () => {
    const s = new VectorStore(DIM, 2);
    const a = s.addChunk(meta("a.md"), vec(1));
    const b = s.addChunk(meta("a.md"), vec(2));
    const c = s.addChunk(meta("a.md"), vec(3)); // forces growth
    expect([a.slot, b.slot, c.slot]).toEqual([0, 1, 2]);
    expect(s.slotCount).toBe(3);
    s.removeChunk(b.id);
    expect(s.liveCount).toBe(2);
    expect(s.chunkIdAt(1)).toBe(-1);
    const d = s.addChunk(meta("a.md"), vec(4));
    expect(d.slot).toBe(1); // reused
    expect(d.id).toBeGreaterThan(c.id); // ids are never reused
    expect(Array.from(s.getVector(1))).toEqual(Array.from(vec(4)));
    expect(Array.from(s.getVector(2))).toEqual(Array.from(vec(3)));
    expect(s.slotCount).toBe(3);
  });

  it("setFile replaces chunks; rename keeps vectors; removeFile frees slots", () => {
    const s = new VectorStore(DIM);
    s.setFile({ path: "x.md", mtime: 1, size: 1, hash: "a", status: "indexed", indexedAt: 0 }, [meta("x.md", 0), meta("x.md", 1)], [vec(1), vec(2)]);
    s.setFile({ path: "x.md", mtime: 2, size: 1, hash: "b", status: "indexed", indexedAt: 0 }, [meta("x.md", 0)], [vec(3)]);
    expect(s.liveCount).toBe(1);
    expect(s.files.get("x.md")!.chunkIds).toHaveLength(1);
    const slot = s.chunksOf("x.md")[0].slot;
    expect(s.renameFile("x.md", "y/z.md")).toBe(true);
    expect(s.files.has("x.md")).toBe(false);
    expect(s.chunksOf("y/z.md")[0].path).toBe("y/z.md");
    expect(s.chunksOf("y/z.md")[0].slot).toBe(slot);
    s.removeFile("y/z.md");
    expect(s.liveCount).toBe(0);
    expect(s.files.size).toBe(0);
  });

  it("compaction keeps search results identical", () => {
    const s = new VectorStore(DIM);
    fill(s, 30, 4);
    for (let f = 0; f < 30; f += 2) s.removeFile(`dir${f % 3}/note${f}.md`);
    expect(s.needsCompaction()).toBe(true);
    const q = vec(4242);
    const before = search(s, q, { topK: 10, minScore: -1, scope: allScope, groupByNote: true, maxChunksPerNote: 3 });
    s.compact();
    expect(s.slotCount).toBe(s.liveCount);
    expect(s.needsCompaction()).toBe(false);
    const after = search(s, q, { topK: 10, minScore: -1, scope: allScope, groupByNote: true, maxChunksPerNote: 3 });
    expect(after).toEqual(before);
  });

  it("serialize/deserialize round trip", () => {
    const s = new VectorStore(DIM);
    fill(s, 5, 3);
    s.removeFile("dir1/note1.md");
    const t = VectorStore.deserialize(DIM, s.serialize());
    expect(t.serialize()).toEqual(s.serialize());
    // ids continue after the max even after reload
    const n = t.addChunk(meta("n.md"), vec(9));
    expect(n.id).toBeGreaterThan(Math.max(...[...s.chunks.keys()]));
  });

  it("detects size mismatch as corruption", () => {
    const s = new VectorStore(DIM);
    fill(s, 2, 2);
    const ser = s.serialize();
    expect(() => VectorStore.deserialize(DIM, { ...ser, vectors: ser.vectors.slice(1) })).toThrow(CorruptIndexError);
  });
});

describe("IndexStorage", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "svs-test-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("save → load round trip", async () => {
    const st = new IndexStorage(dir);
    const s = new VectorStore(DIM);
    fill(s, 10, 3);
    const m = await st.save(manifestBase(), s);
    expect(m.slotCount).toBe(30);
    const loaded = await st.load();
    expect(loaded).not.toBeNull();
    expect(loaded!.manifest).toEqual(m);
    expect(loaded!.store.serialize()).toEqual(s.serialize());
  });

  it("detects vectors.f32 size mismatch and broken JSON", async () => {
    const st = new IndexStorage(dir);
    const s = new VectorStore(DIM);
    fill(s, 3, 2);
    await st.save(manifestBase(), s);
    await truncate(join(dir, "vectors.f32"), 10);
    await expect(st.load()).rejects.toBeInstanceOf(CorruptIndexError);
    await st.save(manifestBase(), s);
    await writeFile(join(dir, "chunks.json"), "{broken");
    await expect(st.load()).rejects.toBeInstanceOf(CorruptIndexError);
    await st.quarantine();
    expect(await st.hasIndex()).toBe(false);
  });

  it("lock: blocks when another live process holds a fresh lock", async () => {
    const st = new IndexStorage(dir);
    expect(await st.acquireLock(111, 1_000_000, () => true)).toBe(true);
    expect(await st.acquireLock(222, 1_000_000 + 1000, () => true)).toBe(false);
    expect(await st.acquireLock(222, 1_000_000 + 11 * 60 * 1000, () => true)).toBe(true); // stale
    expect(await st.acquireLock(333, 1_000_000 + 11 * 60 * 1000, () => false)).toBe(true); // dead pid
  });
});
