// Brute-force cosine search over the VectorStore (SPEC §9.1). Pure logic.

import { compileMatcher, type ScopeRules } from "../scope/ScopeRules";
import { l2normalize, type VectorStore } from "../store/VectorStore";

export interface SearchOptions {
  topK: number;
  minScore: number;
  scope: ScopeRules;
  excludePaths?: string[];
  groupByNote: boolean;
  maxChunksPerNote: number;
}

export interface SearchHitChunk {
  chunkId: number;
  score: number;
  headingPath: string[];
  startLine: number;
  endLine: number;
  preview: string;
}

export interface SearchHit {
  path: string;
  score: number;
  chunks: SearchHitChunk[];
}

export const DEFAULT_SEARCH_OPTIONS: Omit<SearchOptions, "scope"> = {
  topK: 20,
  minScore: 0,
  groupByNote: true,
  maxChunksPerNote: 3,
};

/** Fixed-size min-heap of (score, slot) pairs. */
class TopKHeap {
  private scores: Float64Array;
  private slots: Int32Array;
  size = 0;
  constructor(readonly capacity: number) {
    this.scores = new Float64Array(capacity);
    this.slots = new Int32Array(capacity);
  }
  get minScore(): number {
    return this.size < this.capacity ? -Infinity : this.scores[0];
  }
  push(score: number, slot: number): void {
    if (this.size < this.capacity) {
      let i = this.size++;
      this.scores[i] = score;
      this.slots[i] = slot;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (this.scores[p] <= this.scores[i]) break;
        this.swap(i, p);
        i = p;
      }
    } else if (score > this.scores[0]) {
      this.scores[0] = score;
      this.slots[0] = slot;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < this.size && this.scores[l] < this.scores[m]) m = l;
        if (r < this.size && this.scores[r] < this.scores[m]) m = r;
        if (m === i) break;
        this.swap(i, m);
        i = m;
      }
    }
  }
  private swap(a: number, b: number): void {
    const s = this.scores[a];
    this.scores[a] = this.scores[b];
    this.scores[b] = s;
    const t = this.slots[a];
    this.slots[a] = this.slots[b];
    this.slots[b] = t;
  }
  /** Entries sorted by score descending. */
  sorted(): { score: number; slot: number }[] {
    const out: { score: number; slot: number }[] = [];
    for (let i = 0; i < this.size; i++) out.push({ score: this.scores[i], slot: this.slots[i] });
    return out.sort((a, b) => b.score - a.score);
  }
}

export class SearchEngine {
  constructor(private readonly getStore: () => VectorStore | null) {}

  search(queryVector: Float32Array, opts: SearchOptions): SearchHit[] {
    const store = this.getStore();
    if (!store) return [];
    return search(store, queryVector, opts);
  }
}

export function search(store: VectorStore, queryVector: Float32Array, opts: SearchOptions): SearchHit[] {
  const dim = store.dim;
  if (queryVector.length !== dim) throw new Error(`query dimension ${queryVector.length} != index dimension ${dim}`);
  const topK = Math.max(1, opts.topK);
  const perNote = Math.max(1, opts.maxChunksPerNote);
  const heap = new TopKHeap(topK);
  const best = new Map<string, number>();
  const scores = opts.groupByNote ? new Float64Array(store.slotCount).fill(-Infinity) : null;
  const inScope = compileMatcher(opts.scope);
  const excluded = new Set(opts.excludePaths ?? []);
  const pathOk = new Map<string, boolean>();
  const vectors = store.rawVectors;
  const n = store.slotCount;

  for (let slot = 0; slot < n; slot++) {
    const id = store.chunkIdAt(slot);
    if (id < 0) continue;
    const chunk = store.chunks.get(id);
    if (!chunk) continue;
    let ok = pathOk.get(chunk.path);
    if (ok === undefined) {
      ok = !excluded.has(chunk.path) && inScope(chunk.path);
      pathOk.set(chunk.path, ok);
    }
    if (!ok) continue;
    let s = 0;
    const base = slot * dim;
    for (let i = 0; i < dim; i++) s += vectors[base + i] * queryVector[i];
    if (s < opts.minScore) continue;
    if (scores) {
      scores[slot] = s;
      const prev = best.get(chunk.path);
      if (prev === undefined || s > scores[prev]) best.set(chunk.path, slot);
    } else if (s > heap.minScore) heap.push(s, slot);
  }

  if (scores) for (const slot of best.values()) heap.push(scores[slot], slot);
  const ranked = heap.sorted();
  const toChunk = (score: number, slot: number): SearchHitChunk | null => {
    const c = store.chunks.get(store.chunkIdAt(slot));
    if (!c) return null;
    return {
      chunkId: c.id,
      score,
      headingPath: c.headingPath,
      startLine: c.startLine,
      endLine: c.endLine,
      preview: c.preview,
    };
  };

  if (!scores) {
    const hits: SearchHit[] = [];
    for (const { score, slot } of ranked) {
      const c = toChunk(score, slot);
      if (c) hits.push({ path: store.chunks.get(c.chunkId)!.path, score, chunks: [c] });
      if (hits.length >= topK) break;
    }
    return hits;
  }

  return ranked.map(({ score, slot }) => {
    const path = store.chunks.get(store.chunkIdAt(slot))!.path;
    const matches = new TopKHeap(perNote);
    for (const id of store.files.get(path)!.chunkIds) {
      const i = store.chunks.get(id)!.slot;
      if (scores[i] > matches.minScore) matches.push(scores[i], i);
    }
    return { path, score, chunks: matches.sorted().map((m) => toChunk(m.score, m.slot)!) };
  });
}

/** Mean of a note's chunk vectors, L2-normalized (for "related notes"). */
export function noteVector(store: VectorStore, path: string): Float32Array | null {
  const chunks = store.chunksOf(path);
  if (chunks.length === 0) return null;
  const v = new Float32Array(store.dim);
  for (const c of chunks) {
    const cv = store.getVector(c.slot);
    for (let i = 0; i < v.length; i++) v[i] += cv[i];
  }
  return l2normalize(v);
}
