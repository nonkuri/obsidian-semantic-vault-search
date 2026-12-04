import { describe, expect, it } from "vitest";
import { noteVector, search, type SearchOptions } from "../src/search/SearchEngine";
import { VectorStore } from "../src/store/VectorStore";

const e = (i: number, dim = 4) => {
  const v = new Float32Array(dim);
  v[i] = 1;
  return v;
};
const mix = (a: number, b: number, wa: number) => {
  const v = new Float32Array(4);
  v[a] = wa;
  v[b] = Math.sqrt(1 - wa * wa);
  return v;
};

function build() {
  const s = new VectorStore(4);
  const add = (path: string, vecs: Float32Array[]) =>
    s.setFile(
      { path, mtime: 0, size: 0, hash: "", status: "indexed", indexedAt: 0 },
      vecs.map((_, i) => ({ path, headingPath: [], startLine: i, endLine: i, preview: `${path}#${i}` })),
      vecs,
    );
  add("A/a.md", [mix(0, 1, 0.99), mix(0, 1, 0.9), mix(0, 1, 0.8), mix(0, 1, 0.7)]);
  add("B/b.md", [mix(0, 2, 0.95)]);
  add("C/c.md", [mix(0, 3, 0.5)]);
  add("root.md", [e(1)]);
  return s;
}

const opts = (o: Partial<SearchOptions> = {}): SearchOptions => ({
  topK: 20,
  minScore: -1,
  scope: { rules: { "": "include" } },
  groupByNote: true,
  maxChunksPerNote: 3,
  ...o,
});

describe("SearchEngine", () => {
  it("ranks by cosine similarity", () => {
    const hits = search(build(), e(0), opts());
    expect(hits.map((h) => h.path)).toEqual(["A/a.md", "B/b.md", "C/c.md", "root.md"]);
    expect(hits[0].score).toBeCloseTo(0.99, 5);
    expect(hits[1].score).toBeCloseTo(0.95, 5);
  });

  it("excludes chunks outside the scope", () => {
    const hits = search(build(), e(0), opts({ scope: { rules: { "": "include", A: "exclude" } } }));
    expect(hits.map((h) => h.path)).not.toContain("A/a.md");
    const only = search(build(), e(0), opts({ scope: { rules: { "": "exclude", B: "include" } } }));
    expect(only.map((h) => h.path)).toEqual(["B/b.md"]);
  });

  it("groups by note and caps chunks per note", () => {
    const hits = search(build(), e(0), opts({ maxChunksPerNote: 2 }));
    const a = hits.find((h) => h.path === "A/a.md")!;
    expect(a.chunks).toHaveLength(2);
    expect(a.chunks[0].score).toBeGreaterThan(a.chunks[1].score);
    expect(a.score).toBe(a.chunks[0].score);
    const top1 = search(build(), e(0), opts({ topK: 1 }));
    expect(top1).toHaveLength(1);
    const ungrouped = search(build(), e(0), opts({ groupByNote: false, topK: 3 }));
    expect(ungrouped.map((h) => h.path)).toEqual(["A/a.md", "B/b.md", "A/a.md"]);
  });

  it("honours excludePaths and minScore", () => {
    const hits = search(build(), e(0), opts({ excludePaths: ["A/a.md"] }));
    expect(hits[0].path).toBe("B/b.md");
    const strict = search(build(), e(0), opts({ minScore: 0.9 }));
    expect(strict.map((h) => h.path)).toEqual(["A/a.md", "B/b.md"]);
  });

  it("noteVector averages and normalizes", () => {
    const v = noteVector(build(), "A/a.md")!;
    const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
    expect(n).toBeCloseTo(1, 5);
    expect(noteVector(build(), "missing.md")).toBeNull();
  });
});

describe("SearchEngine performance (SPEC §10)", () => {
  it("brute force over 100k × 384 runs in well under a second", () => {
    const dim = 384;
    const n = 100_000;
    const s = new VectorStore(dim, n);
    const v = new Float32Array(dim);
    const files = 10_000;
    for (let f = 0; f < files; f++) {
      const path = `f${f % 50}/n${f}.md`;
      const chunks = [];
      const vecs = [];
      for (let i = 0; i < n / files; i++) {
        for (let k = 0; k < dim; k++) v[k] = Math.sin(f * 13 + i * 7 + k);
        vecs.push(v.slice());
        chunks.push({ path, headingPath: [], startLine: 0, endLine: 0, preview: "" });
      }
      s.setFile({ path, mtime: 0, size: 0, hash: "", status: "indexed", indexedAt: 0 }, chunks, vecs);
    }
    const q = new Float32Array(dim).fill(1 / Math.sqrt(dim));
    const scope = { rules: { "": "include" as const, f3: "exclude" as const } };
    search(s, q, opts({ scope })); // warm-up (JIT)
    const t0 = performance.now();
    const hits = search(s, q, opts({ scope }));
    const ms = performance.now() - t0;
    console.log(`brute force 100k x 384: ${ms.toFixed(1)} ms`);
    expect(hits.length).toBe(20);
    expect(ms).toBeLessThan(1000); // target is 100 ms on the reference machine; generous for CI
  }, 60_000);
});

it("returns all top notes even when one note owns the top 120 chunks", () => {
  const store = new VectorStore(4);
  for (let i = 0; i < 20; i++) {
    const path = i + ".md";
    const vectors = Array.from({ length: i ? 1 : 120 }, () => i ? mix(0, 1, 0.8) : e(0));
    store.setFile({ path, mtime: 0, size: 0, hash: "", status: "indexed", indexedAt: 0 },
      vectors.map(() => ({ path, headingPath: [], startLine: 0, endLine: 0, preview: "" })), vectors);
  }
  const hits = search(store, e(0), opts());
  expect(hits).toHaveLength(20);
  expect(hits[0].chunks).toHaveLength(3);
});
