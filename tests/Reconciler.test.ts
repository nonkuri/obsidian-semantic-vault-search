import { describe, expect, it } from "vitest";
import { diff, type FileStat } from "../src/indexing/Reconciler";
import type { FileRecord } from "../src/store/VectorStore";

const rec = (path: string, mtime: number, size: number, status: FileRecord["status"] = "indexed"): FileRecord => ({
  path,
  mtime,
  size,
  hash: "h",
  chunkIds: [],
  status,
  indexedAt: 0,
});
const st = (path: string, mtime: number, size: number): FileStat => ({ path, mtime, size });

describe("Reconciler.diff", () => {
  const inScope = (p: string) => !p.startsWith("Out/");

  it("returns the right operation for each case", () => {
    const current = [
      st("new.md", 50, 1),
      st("same.md", 10, 1),
      st("changed-mtime.md", 30, 1),
      st("changed-size.md", 10, 2),
      st("failed.md", 10, 1),
      st("Out/moved-out.md", 10, 1),
      st("Out/never.md", 10, 1),
      st("skipped.md", 10, 5),
    ];
    const records = [
      rec("same.md", 10, 1),
      rec("changed-mtime.md", 20, 1),
      rec("changed-size.md", 10, 1),
      rec("failed.md", 10, 1, "failed"),
      rec("Out/moved-out.md", 10, 1),
      rec("deleted.md", 10, 1),
      rec("skipped.md", 10, 5, "skipped"),
    ];
    const ops = diff(current, records, inScope);
    expect(ops).toEqual([
      { type: "remove", path: "Out/moved-out.md", reason: "out-of-scope" },
      { type: "remove", path: "deleted.md", reason: "deleted" },
      { type: "upsert", path: "new.md", reason: "new", mtime: 50 },
      { type: "upsert", path: "changed-mtime.md", reason: "modified", mtime: 30 },
      { type: "upsert", path: "changed-size.md", reason: "modified", mtime: 10 },
      { type: "upsert", path: "failed.md", reason: "failed", mtime: 10 },
    ]);
  });

  it("orders upserts by mtime descending", () => {
    const ops = diff([st("a.md", 1, 1), st("b.md", 3, 1), st("c.md", 2, 1)], [], () => true);
    expect(ops.map((o) => o.path)).toEqual(["b.md", "c.md", "a.md"]);
  });
});
