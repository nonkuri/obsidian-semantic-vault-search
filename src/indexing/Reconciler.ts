// Start-up difference scan (SPEC §8.5). The diff itself is pure and unit-tested.

import type { FileRecord } from "../store/VectorStore";

export interface FileStat {
  path: string;
  mtime: number;
  size: number;
}

export type Operation =
  | { type: "upsert"; path: string; reason: "new" | "modified" | "failed"; mtime: number }
  | { type: "remove"; path: string; reason: "deleted" | "out-of-scope" };

/**
 * Compute the operations that bring the index in line with the vault.
 * `current` is the list of candidate files (Markdown, not excluded by patterns);
 * `inScope` is the index scope. Removals come first, then upserts by mtime (newest first).
 */
export function diff(current: FileStat[], records: FileRecord[], inScope: (path: string) => boolean, maxBytes?: number): Operation[] {
  const recs = new Map(records.map((r) => [r.path, r]));
  const present = new Set<string>();
  const upserts: Extract<Operation, { type: "upsert" }>[] = [];
  const removes: Extract<Operation, { type: "remove" }>[] = [];

  for (const f of current) {
    present.add(f.path);
    if (!inScope(f.path)) continue;
    const r = recs.get(f.path);
    if (!r) upserts.push({ type: "upsert", path: f.path, reason: "new", mtime: f.mtime });
    else if (r.status === "failed") upserts.push({ type: "upsert", path: f.path, reason: "failed", mtime: f.mtime });
    else if (r.mtime !== f.mtime || r.size !== f.size || (maxBytes !== undefined && (f.size > maxBytes) !== (r.status === "skipped")))
      upserts.push({ type: "upsert", path: f.path, reason: "modified", mtime: f.mtime });
  }
  for (const r of records) {
    if (!present.has(r.path)) removes.push({ type: "remove", path: r.path, reason: "deleted" });
    else if (!inScope(r.path)) removes.push({ type: "remove", path: r.path, reason: "out-of-scope" });
  }
  const byPath = (a: { path: string }, b: { path: string }) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  upserts.sort((a, b) => b.mtime - a.mtime || byPath(a, b));
  removes.sort(byPath);
  return [...removes, ...upserts];
}
