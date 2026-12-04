import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IndexQueue, type QueueOp } from "../src/indexing/IndexQueue";

function makeQueue(debounceMs = 3000, readConcurrency = 2) {
  const log: string[] = [];
  let failCommit = false;
  const q = new IndexQueue<string>(
    {
      prepare: async (op) => {
        log.push(`prepare:${op.kind}:${op.path}`);
        return op.path;
      },
      commit: async (op) => {
        if (failCommit) throw new Error("provider down");
        log.push(op.kind === "rename" ? `commit:rename:${op.oldPath}->${op.path}${op.thenUpsert ? "+upsert" : ""}` : `commit:${op.kind}:${op.path}`);
      },
    },
    { debounceMs, readConcurrency },
  );
  return { q, log, setFail: (v: boolean) => (failCommit = v) };
}

describe("IndexQueue", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("debounces repeated ops on the same path and runs only the last", async () => {
    const { q, log } = makeQueue();
    q.push({ kind: "upsert", path: "a.md" });
    await vi.advanceTimersByTimeAsync(1000);
    q.push({ kind: "upsert", path: "a.md" });
    await vi.advanceTimersByTimeAsync(1000);
    q.push({ kind: "upsert", path: "a.md" });
    await vi.advanceTimersByTimeAsync(2999);
    expect(log).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await q.whenIdle();
    expect(log.filter((l) => l.startsWith("commit"))).toEqual(["commit:upsert:a.md"]);
  });

  it("pushMany runs immediately and in order", async () => {
    const { q, log } = makeQueue();
    const ops: QueueOp[] = ["c", "a", "b"].map((p) => ({ kind: "upsert", path: `${p}.md` }));
    q.pushMany(ops);
    await vi.runAllTimersAsync();
    await q.whenIdle();
    expect(log.filter((l) => l.startsWith("commit"))).toEqual(["commit:upsert:c.md", "commit:upsert:a.md", "commit:upsert:b.md"]);
  });

  it("rename after a pending upsert becomes rename + upsert", async () => {
    const { q, log } = makeQueue();
    q.push({ kind: "upsert", path: "old.md" });
    q.push({ kind: "rename", oldPath: "old.md", path: "new.md" });
    await vi.advanceTimersByTimeAsync(3000);
    await q.whenIdle();
    expect(log.filter((l) => l.startsWith("commit"))).toEqual(["commit:rename:old.md->new.md+upsert"]);
  });

  it("pause stops processing and resume continues", async () => {
    const { q, log } = makeQueue(0);
    q.pause();
    q.pushMany([{ kind: "upsert", path: "a.md" }]);
    await vi.runAllTimersAsync();
    expect(log.filter((l) => l.startsWith("commit"))).toEqual([]);
    expect(q.progress().phase).toBe("paused");
    q.resume();
    await q.whenIdle();
    expect(log.filter((l) => l.startsWith("commit"))).toEqual(["commit:upsert:a.md"]);
  });

  it("a failing commit blocks the queue and keeps the op", async () => {
    const { q, log, setFail } = makeQueue(0);
    setFail(true);
    q.pushMany([{ kind: "upsert", path: "a.md" }, { kind: "upsert", path: "b.md" }]);
    await vi.runAllTimersAsync();
    expect(q.blocked).toBe(true);
    expect(q.progress().phase).toBe("blocked");
    expect(q.size).toBe(2);
    setFail(false);
    q.resume();
    await q.whenIdle();
    expect(log.filter((l) => l.startsWith("commit"))).toEqual(["commit:upsert:a.md", "commit:upsert:b.md"]);
  });

  it("reads ahead up to readConcurrency while committing serially", async () => {
    const order: string[] = [];
    let release: (() => void) | null = null;
    const q = new IndexQueue<string>(
      {
        prepare: async (op) => {
          order.push(`p:${op.path}`);
          return op.path;
        },
        commit: async (op) => {
          order.push(`c:${op.path}`);
          if (op.path === "1") await new Promise<void>((r) => (release = r));
        },
      },
      { debounceMs: 0, readConcurrency: 2 },
    );
    q.pushMany(["1", "2", "3", "4"].map((p) => ({ kind: "upsert", path: p })));
    await vi.advanceTimersByTimeAsync(0);
    // while "1" is committing, "2" and "3" are read ahead (2 = readConcurrency), "4" is not yet
    expect(order).toEqual(["p:1", "p:2", "p:3", "c:1"]);
    release!();
    await q.whenIdle();
    expect(order.filter((o) => o.startsWith("c:"))).toEqual(["c:1", "c:2", "c:3", "c:4"]);
  });
});
