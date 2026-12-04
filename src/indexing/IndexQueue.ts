// Debounced, serialized work queue for index updates (SPEC §8.4). No Obsidian dependencies.
// - Operations on the same path are debounced; only the last one runs.
// - Commits (embedding + store update) run one at a time, in order.
// - The "prepare" stage (file reading) runs up to `readConcurrency` items ahead.

export type QueueOp =
  | { kind: "upsert"; path: string }
  | { kind: "remove"; path: string }
  | { kind: "rename"; oldPath: string; path: string; thenUpsert?: boolean };

export type Prepared<P> = { ok: true; value: P } | { ok: false; error: unknown };

export interface QueueHandlers<P> {
  prepare(op: QueueOp): Promise<P>;
  /** Throwing from commit blocks the queue (the op is put back) until resume() is called. */
  commit(op: QueueOp, prepared: Prepared<P>): Promise<void>;
}

export interface QueueProgress {
  /** Ops completed since the queue was last idle. */
  done: number;
  /** done + everything still pending in this run. */
  total: number;
  phase: "idle" | "reading" | "embedding" | "paused" | "blocked";
  current?: string;
  error?: string;
}

interface Waiting {
  op: QueueOp;
  timer: number;
}

interface InFlight<P> {
  op: QueueOp;
  result: Promise<Prepared<P>>;
}

export class IndexQueue<P> {
  private waiting = new Map<string, Waiting>();
  private ready: QueueOp[] = [];
  private preparing: InFlight<P>[] = [];
  private committing: QueueOp | null = null;
  private _paused = false;
  private blockedError: unknown = null;
  private stopped = false;
  private done = 0;
  private listeners = new Set<(p: QueueProgress) => void>();
  private idleWaiters: (() => void)[] = [];

  constructor(
    private readonly handlers: QueueHandlers<P>,
    public opts: { debounceMs: number; readConcurrency: number },
  ) {}

  get paused(): boolean {
    return this._paused;
  }

  get blocked(): boolean {
    return this.blockedError !== null;
  }

  /** Number of ops not yet completed (waiting, ready, in flight). */
  get size(): number {
    return this.waiting.size + this.ready.length + this.preparing.length + (this.committing ? 1 : 0);
  }

  onProgress(cb: (p: QueueProgress) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  progress(): QueueProgress {
    const pending = this.ready.length + this.preparing.length + (this.committing ? 1 : 0);
    let phase: QueueProgress["phase"] = "idle";
    if (this.blockedError !== null) phase = "blocked";
    else if (this._paused && this.size > 0) phase = "paused";
    else if (this.committing) phase = "embedding";
    else if (this.preparing.length > 0) phase = "reading";
    return {
      done: this.done,
      total: this.done + pending,
      phase,
      current: this.committing ? opPath(this.committing) : this.preparing[0] ? opPath(this.preparing[0].op) : undefined,
      error: this.blockedError !== null ? errorMessage(this.blockedError) : undefined,
    };
  }

  private emit(): void {
    const p = this.progress();
    for (const l of this.listeners) l(p);
  }

  /** Enqueue an operation. With debounce, repeated ops on the same path collapse into the last one. */
  push(op: QueueOp, debounce = true): void {
    if (this.stopped) return;
    if (op.kind === "rename") {
      // A pending op on the old path becomes irrelevant; remember to re-read if it was an upsert.
      const prev = this.cancelPath(op.oldPath);
      if (prev?.kind === "upsert") op = { ...op, thenUpsert: true };
    }
    const key = opPath(op);
    const existing = this.cancelPath(key);
    if (existing?.kind === "rename" && op.kind === "upsert") {
      // Keep the rename and re-read afterwards.
      op = { ...existing, thenUpsert: true };
    }
    if (!debounce || this.opts.debounceMs <= 0) {
      this.ready.push(op);
      this.pump();
      return;
    }
    const timer = window.setTimeout(() => {
      this.waiting.delete(key);
      // Edits made by the user go ahead of bulk work.
      this.ready.unshift(op);
      this.pump();
    }, this.opts.debounceMs);
    this.waiting.set(key, { op, timer });
    this.emit();
  }

  /** Enqueue many ops without debounce, preserving order (e.g. from the reconciler). */
  pushMany(ops: QueueOp[]): void {
    if (this.stopped) return;
    const keys = new Set(ops.map(opPath));
    // Drop older duplicates still sitting in the ready list.
    this.ready = this.ready.filter((o) => !keys.has(opPath(o)));
    for (const k of keys) {
      const w = this.waiting.get(k);
      if (w) {
        window.clearTimeout(w.timer);
        this.waiting.delete(k);
      }
    }
    this.ready.push(...ops);
    this.pump();
  }

  /** Remove a not-yet-started op for the path; returns it if found. */
  private cancelPath(path: string): QueueOp | undefined {
    const w = this.waiting.get(path);
    if (w) {
      window.clearTimeout(w.timer);
      this.waiting.delete(path);
      return w.op;
    }
    const i = this.ready.findIndex((o) => opPath(o) === path);
    if (i >= 0) return this.ready.splice(i, 1)[0];
    return undefined;
  }

  pause(): void {
    this._paused = true;
    this.emit();
  }

  resume(): void {
    this._paused = false;
    this.blockedError = null;
    this.pump();
    this.emit();
  }

  clear(): void {
    for (const w of this.waiting.values()) window.clearTimeout(w.timer);
    this.waiting.clear();
    this.ready = [];
    this.preparing = [];
    if (!this.committing) this.finishRunIfIdle();
    this.emit();
  }

  stop(): void {
    this.stopped = true;
    this.clear();
    this.listeners.clear();
  }

  /** Resolves when nothing is pending or in flight. */
  whenIdle(): Promise<void> {
    if (this.size === 0) return Promise.resolve();
    return new Promise((r) => this.idleWaiters.push(r));
  }

  /** Flush debounce timers so waiting ops become ready now. */
  flushDebounced(): void {
    for (const [k, w] of this.waiting) {
      window.clearTimeout(w.timer);
      this.waiting.delete(k);
      this.ready.unshift(w.op);
    }
    this.pump();
  }

  private pump(): void {
    if (this.stopped) return;
    if (!this._paused && this.blockedError === null) {
      this.fillPrepares();
      if (!this.committing && this.preparing.length > 0) void this.commitNext();
    }
    this.emit();
    this.finishRunIfIdle();
  }

  /** Start reading ahead: up to readConcurrency prepared-but-not-committed ops. */
  private fillPrepares(): void {
    while (this.preparing.length < Math.max(1, this.opts.readConcurrency) && this.ready.length > 0) {
      const op = this.ready.shift() as QueueOp;
      const result = this.handlers.prepare(op).then(
        (value): Prepared<P> => ({ ok: true, value }),
        (error): Prepared<P> => ({ ok: false, error }),
      );
      this.preparing.push({ op, result });
    }
  }

  private async commitNext(): Promise<void> {
    const head = this.preparing[0];
    this.committing = head.op;
    this.emit();
    const prepared = await head.result;
    // clear() or stop() may have dropped it while we were waiting
    if (this.preparing[0] !== head) {
      this.committing = null;
      this.pump();
      return;
    }
    if (this._paused) {
      // Leave it prepared; it will be committed after resume.
      this.committing = null;
      this.emit();
      return;
    }
    this.preparing.shift();
    this.fillPrepares();
    try {
      await this.handlers.commit(head.op, prepared);
      this.done++;
    } catch (e) {
      // Put the op back in front; everything prepared after it is re-read later.
      const rest = this.preparing.map((p) => p.op);
      this.preparing = [];
      this.ready.unshift(head.op, ...rest);
      this.blockedError = e;
    }
    this.committing = null;
    this.pump();
  }

  private finishRunIfIdle(): void {
    if (this.size === 0) {
      this.done = 0;
      const w = this.idleWaiters;
      this.idleWaiters = [];
      for (const r of w) r();
    }
  }
}

export function opPath(op: QueueOp): string {
  return op.path;
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
