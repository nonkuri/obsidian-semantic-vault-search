// In-memory index: file records, chunk records and a slot-addressed Float32 vector buffer
// (SPEC §4.3, §4.4). Pure logic, no Obsidian or fs dependencies.

export interface FileRecord {
  path: string;
  mtime: number;
  size: number;
  hash: string;
  chunkIds: number[];
  status: "indexed" | "failed" | "skipped";
  error?: string;
  indexedAt: number;
}

export interface ChunkRecord {
  id: number;
  path: string;
  slot: number;
  headingPath: string[];
  startLine: number;
  endLine: number;
  preview: string;
}

export type NewChunk = Omit<ChunkRecord, "id" | "slot">;

export class CorruptIndexError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CorruptIndexError";
  }
}

/** Serialized form of the store (what IndexStorage writes to disk). */
export interface SerializedStore {
  files: Record<string, FileRecord>;
  chunks: { nextId: number; chunks: Record<string, ChunkRecord> };
  /** Exactly slotCount * dim floats. */
  vectors: Float32Array;
  slotCount: number;
  liveCount: number;
}

export const COMPACTION_THRESHOLD = 0.7;

export class VectorStore {
  readonly dim: number;
  private vectors: Float32Array;
  private _slotCount = 0;
  /** chunk id stored at each slot, -1 for a free slot. */
  private slotChunk: Int32Array;
  private freeSlots: number[] = [];
  private nextId = 1;
  readonly chunks = new Map<number, ChunkRecord>();
  readonly files = new Map<string, FileRecord>();
  /** Incremented on every mutation; lets callers detect changes cheaply. */
  version = 0;

  constructor(dim: number, initialCapacity = 1024) {
    if (!Number.isInteger(dim) || dim <= 0) throw new Error(`invalid dimension: ${dim}`);
    this.dim = dim;
    const cap = Math.max(1, initialCapacity);
    this.vectors = new Float32Array(cap * dim);
    this.slotChunk = new Int32Array(cap).fill(-1);
  }

  get slotCount(): number {
    return this._slotCount;
  }

  get liveCount(): number {
    return this.chunks.size;
  }

  get capacity(): number {
    return this.slotChunk.length;
  }

  private ensureCapacity(slots: number): void {
    if (slots <= this.capacity) return;
    let cap = this.capacity;
    while (cap < slots) cap *= 2;
    const v = new Float32Array(cap * this.dim);
    v.set(this.vectors.subarray(0, this._slotCount * this.dim));
    this.vectors = v;
    const sc = new Int32Array(cap).fill(-1);
    sc.set(this.slotChunk.subarray(0, this._slotCount));
    this.slotChunk = sc;
  }

  private allocSlot(): number {
    if (this.freeSlots.length > 0) return this.freeSlots.pop() as number;
    this.ensureCapacity(this._slotCount + 1);
    return this._slotCount++;
  }

  addChunk(meta: NewChunk, vector: Float32Array): ChunkRecord {
    if (vector.length !== this.dim) throw new Error(`vector dimension ${vector.length} != ${this.dim}`);
    const slot = this.allocSlot();
    const id = this.nextId++;
    this.vectors.set(vector, slot * this.dim);
    this.slotChunk[slot] = id;
    const rec: ChunkRecord = { ...meta, id, slot };
    this.chunks.set(id, rec);
    this.version++;
    return rec;
  }

  removeChunk(id: number): void {
    const rec = this.chunks.get(id);
    if (!rec) return;
    this.chunks.delete(id);
    this.slotChunk[rec.slot] = -1;
    this.vectors.fill(0, rec.slot * this.dim, (rec.slot + 1) * this.dim);
    this.freeSlots.push(rec.slot);
    this.version++;
  }

  getVector(slot: number): Float32Array {
    return this.vectors.subarray(slot * this.dim, (slot + 1) * this.dim);
  }

  /** Raw access for the search loop. */
  get rawVectors(): Float32Array {
    return this.vectors;
  }

  chunkIdAt(slot: number): number {
    return this.slotChunk[slot];
  }

  // ---- file-level operations ----------------------------------------------------------

  /** Replace all chunks of a file and set its record. */
  setFile(record: Omit<FileRecord, "chunkIds">, chunks: NewChunk[], vectors: Float32Array[]): FileRecord {
    if (chunks.length !== vectors.length) throw new Error("chunks/vectors length mismatch");
    this.removeFileChunks(record.path);
    const ids = chunks.map((c, i) => this.addChunk({ ...c, path: record.path }, vectors[i]).id);
    const rec: FileRecord = { ...record, chunkIds: ids };
    this.files.set(record.path, rec);
    this.version++;
    return rec;
  }

  /** Update a file record without touching its chunks (e.g. mtime-only change, failure). */
  putFileRecord(record: FileRecord): void {
    this.files.set(record.path, record);
    this.version++;
  }

  private removeFileChunks(path: string): void {
    const old = this.files.get(path);
    if (!old) return;
    for (const id of old.chunkIds) this.removeChunk(id);
  }

  removeFile(path: string): boolean {
    if (!this.files.has(path)) return false;
    this.removeFileChunks(path);
    this.files.delete(path);
    this.version++;
    return true;
  }

  renameFile(oldPath: string, newPath: string): boolean {
    const rec = this.files.get(oldPath);
    if (!rec) return false;
    if (oldPath !== newPath) this.removeFile(newPath);
    this.files.delete(oldPath);
    this.files.set(newPath, { ...rec, path: newPath });
    for (const id of rec.chunkIds) {
      const c = this.chunks.get(id);
      if (c) c.path = newPath;
    }
    this.version++;
    return true;
  }

  chunksOf(path: string): ChunkRecord[] {
    const rec = this.files.get(path);
    if (!rec) return [];
    return rec.chunkIds.map((id) => this.chunks.get(id)).filter((c): c is ChunkRecord => c !== undefined);
  }

  // ---- compaction ---------------------------------------------------------------------

  needsCompaction(): boolean {
    return this._slotCount > 0 && this.liveCount / this._slotCount < COMPACTION_THRESHOLD;
  }

  /** Re-pack live vectors into slots [0, liveCount) in chunk-id order. */
  compact(): void {
    const live = [...this.chunks.values()].sort((a, b) => a.id - b.id);
    const cap = Math.max(1024, live.length);
    const v = new Float32Array(cap * this.dim);
    const sc = new Int32Array(cap).fill(-1);
    live.forEach((c, i) => {
      v.set(this.getVector(c.slot), i * this.dim);
      sc[i] = c.id;
      c.slot = i;
    });
    this.vectors = v;
    this.slotChunk = sc;
    this._slotCount = live.length;
    this.freeSlots = [];
    this.version++;
  }

  // ---- (de)serialization --------------------------------------------------------------

  serialize(): SerializedStore {
    const files: Record<string, FileRecord> = {};
    for (const [p, r] of this.files) files[p] = r;
    const chunks: Record<string, ChunkRecord> = {};
    for (const [id, c] of this.chunks) chunks[String(id)] = c;
    return {
      files,
      chunks: { nextId: this.nextId, chunks },
      vectors: this.vectors.slice(0, this._slotCount * this.dim),
      slotCount: this._slotCount,
      liveCount: this.liveCount,
    };
  }

  static deserialize(dim: number, data: SerializedStore): VectorStore {
    if (data.vectors.length !== data.slotCount * dim) {
      throw new CorruptIndexError(
        `vectors size mismatch: ${data.vectors.length} floats, expected ${data.slotCount} * ${dim}`,
      );
    }
    const store = new VectorStore(dim, Math.max(1024, data.slotCount));
    store.vectors.set(data.vectors);
    store._slotCount = data.slotCount;
    const used = new Uint8Array(data.slotCount);
    let maxId = 0;
    for (const c of Object.values(data.chunks?.chunks ?? {})) {
      if (!Number.isInteger(c.slot) || c.slot < 0 || c.slot >= data.slotCount || used[c.slot]) {
        throw new CorruptIndexError(`invalid slot ${c.slot} for chunk ${c.id}`);
      }
      used[c.slot] = 1;
      store.slotChunk[c.slot] = c.id;
      store.chunks.set(c.id, { ...c });
      if (c.id > maxId) maxId = c.id;
    }
    for (let s = data.slotCount - 1; s >= 0; s--) if (!used[s]) store.freeSlots.push(s);
    store.nextId = Math.max(data.chunks?.nextId ?? 1, maxId + 1);
    for (const [p, r] of Object.entries(data.files ?? {})) {
      store.files.set(p, { ...r, chunkIds: r.chunkIds.filter((id) => store.chunks.has(id)) });
    }
    return store;
  }
}

/** L2-normalize in place and return the same array. */
export function l2normalize(v: Float32Array): Float32Array {
  let s = 0;
  for (let i = 0; i < v.length; i++) s += v[i] * v[i];
  const n = Math.sqrt(s);
  if (n > 0) for (let i = 0; i < v.length; i++) v[i] /= n;
  return v;
}
