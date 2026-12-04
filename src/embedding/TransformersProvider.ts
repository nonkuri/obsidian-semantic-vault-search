import type { ChunkOutput } from "../indexing/Chunker";
// Local inference with Transformers.js in a Web Worker (SPEC §5.3).

import workerCode from "virtual:transformers-worker";
import {
  abortError,
  ModelNotDownloadedError,
  prefixesFor,
  ProviderUnavailableError,
  QueryTooLongError,
  throwIfAborted,
  type EmbeddingProvider,
  type InitProgress,
} from "./EmbeddingProvider";
import { RUNTIME_SPEC, type ModelFile, type ModelSpec, type ModelStore } from "./modelStore";
import type { MainToWorker, Priority, WorkerToMain } from "./workerProtocol";

const BATCH = 8;

export interface DownloadPlan {
  files: { spec: ModelSpec; file: ModelFile }[];
  totalBytes: number;
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
}

export class TransformersProvider implements EmbeddingProvider {
  readonly id = "transformers";
  readonly maxInputChars = 1000;
  private _dimensions = 0;
  private worker: Worker | null = null;
  private workerUrl: string | null = null;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private modelSpec: ModelSpec | null = null;
  lastLoadMs = 0;
  numThreads = 1;

  constructor(
    readonly modelId: string,
    private readonly store: ModelStore,
  ) {}

  get dimensions(): number {
    return this._dimensions;
  }

  /** Files that still need downloading (model + ORT runtime). */
  async downloadPlan(): Promise<DownloadPlan> {
    this.modelSpec ??= await this.store.specFor(this.modelId);
    const files: DownloadPlan["files"] = [];
    for (const spec of [this.modelSpec, RUNTIME_SPEC]) {
      for (const file of await this.store.missing(spec)) files.push({ spec, file });
    }
    return { files, totalBytes: files.reduce((s, f) => s + f.file.size, 0) };
  }

  /** Download everything in the plan. The caller is responsible for asking the user first. */
  async download(plan: DownloadPlan, onProgress?: (p: InitProgress) => void, signal?: AbortSignal): Promise<void> {
    let base = 0;
    for (const spec of [this.modelSpec, RUNTIME_SPEC]) {
      if (!spec) continue;
      const files = plan.files.filter((f) => f.spec === spec).map((f) => f.file);
      if (files.length === 0) continue;
      await this.store.download(
        spec,
        files,
        (loaded) => onProgress?.({ phase: "download", loaded: base + loaded, total: plan.totalBytes }),
        signal,
      );
      base += files.reduce((s, f) => s + f.size, 0);
    }
  }

  async init(onProgress?: (p: InitProgress) => void): Promise<void> {
    const plan = await this.downloadPlan();
    if (plan.files.length > 0) throw new ModelNotDownloadedError(plan.totalBytes);
    const spec = this.modelSpec as ModelSpec;
    const threads = sharedArrayBufferUsable() ? Math.max(1, Math.min(4, Math.floor((navigator.hardwareConcurrency || 2) / 2))) : 1;
    onProgress?.({ phase: "load", loaded: 0, total: 1 });
    try {
      await this.startWorker(spec, threads, onProgress);
    } catch (e) {
      if (threads === 1) throw e;
      // Multi-threaded WASM can fail in restricted environments: fall back to one thread.
      console.warn("[semantic-vault-search] multi-threaded init failed, retrying with 1 thread:", e);
      await this.dispose();
      await this.startWorker(spec, 1, onProgress);
    }
    onProgress?.({ phase: "load", loaded: 1, total: 1 });
  }

  private async startWorker(spec: ModelSpec, numThreads: number, onProgress?: (p: InitProgress) => void): Promise<void> {
    const wasm = await this.store.read(RUNTIME_SPEC, RUNTIME_SPEC.files[0].path);
    if (!wasm) throw new ModelNotDownloadedError(RUNTIME_SPEC.files[0].size);
    this.workerUrl = URL.createObjectURL(new Blob([workerCode], { type: "text/javascript" }));
    const worker = new Worker(this.workerUrl, { type: "module", name: "semantic-vault-search-embedder" });
    this.worker = worker;
    worker.onmessage = (ev: MessageEvent<WorkerToMain>) => void this.onMessage(spec, ev.data, onProgress);
    worker.onerror = (ev) => this.failAll(new ProviderUnavailableError(ev.message || "worker error"));
    this.numThreads = numThreads;
    const ready = await this.call<{ dimensions: number; loadMs: number }>(
      { type: "init", id: 0, modelId: this.modelId, dtype: "q8", wasmBinary: wasm, numThreads },
      [wasm],
    );
    this._dimensions = ready.dimensions;
    this.lastLoadMs = ready.loadMs;
  }

  private async onMessage(spec: ModelSpec, msg: WorkerToMain, onProgress?: (p: InitProgress) => void): Promise<void> {
    switch (msg.type) {
      case "file-request": {
        const data = await this.resolveFile(spec, msg.key);
        this.post({ type: "file-response", reqId: msg.reqId, data }, data ? [data] : []);
        return;
      }
      case "progress":
        onProgress?.({ phase: "load", loaded: msg.loaded, total: msg.total });
        return;
      case "ready":
        this.settle(msg.id, null, { dimensions: msg.dimensions, loadMs: msg.loadMs });
        return;
      case "fitted":
        this.settle(msg.id, null, msg.chunks);
        return;
      case "result":
        this.settle(msg.id, null, msg.vectors);
        return;
      case "error":
        if (msg.id === -1) {
          console.error("[semantic-vault-search] worker:", msg.message);
          return;
        }
        this.settle(msg.id, msg.aborted ? abortError() : msg.queryTooLong ? new QueryTooLongError() : new ProviderUnavailableError(msg.message));
        return;
    }
  }

  /** Map a Transformers.js cache key ("/models/<repo>/<file>" or "<repo>/<file>") to a local file. */
  private async resolveFile(spec: ModelSpec, key: string): Promise<ArrayBuffer | null> {
    let k = key.replace(/^https?:\/\/[^/]+/, "").replace(/^\/+/, "");
    if (k.startsWith("models/")) k = k.slice("models/".length);
    const prefix = spec.dir + "/";
    if (!k.startsWith(prefix)) return null;
    let rel = k.slice(prefix.length);
    // Cache keys for non-"main" revisions are "<repo>/<revision>/<file>".
    if (!spec.files.some((f) => f.path === rel)) {
      const i = rel.indexOf("/");
      if (i > 0 && spec.files.some((f) => f.path === rel.slice(i + 1))) rel = rel.slice(i + 1);
    }
    return this.store.read(spec, rel);
  }

  private post(msg: MainToWorker, transfer: Transferable[] = []): void {
    this.worker?.postMessage(msg, transfer);
  }

  private call<T>(msg: MainToWorker & { id: number }, transfer: Transferable[] = []): Promise<T> {
    if (!this.worker) return Promise.reject(new ProviderUnavailableError("worker not started"));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.post({ ...msg, id } as MainToWorker, transfer);
    });
  }

  private settle(id: number, err: Error | null, value?: unknown): void {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    if (err) p.reject(err);
    else p.resolve(value);
  }

  private failAll(err: Error): void {
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }

  private async embed(texts: string[], priority: Priority, signal?: AbortSignal): Promise<Float32Array[]> {
    throwIfAborted(signal);
    const id = this.nextId; // id the call below will use
    const onAbort = () => this.post({ type: "cancel", id });
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      return await this.call<Float32Array[]>({ type: "embed", id: 0, texts, priority });
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  async fitDocuments(chunks: ChunkOutput[]): Promise<ChunkOutput[]> {
    const prefix = prefixesFor(this.modelId).passage;
    const fitted: ChunkOutput[] = [];
    for (let i = 0; i < chunks.length; i += BATCH) {
      const batch = await this.call<ChunkOutput[]>({ type: "fit", id: 0, chunks: chunks.slice(i, i + BATCH), prefix });
      for (const c of batch) fitted.push(c);
    }
    return fitted;
  }

  async embedDocuments(texts: string[], signal?: AbortSignal): Promise<Float32Array[]> {
    const { passage } = prefixesFor(this.modelId);
    const out: Float32Array[] = [];
    for (let i = 0; i < texts.length; i += BATCH) {
      throwIfAborted(signal);
      const batch = texts.slice(i, i + BATCH).map((t) => passage + t);
      out.push(...(await this.embed(batch, "low", signal)));
    }
    return out;
  }

  async embedQuery(text: string, signal?: AbortSignal): Promise<Float32Array> {
    const { query } = prefixesFor(this.modelId);
    const [v] = await this.embed([query + text], "high", signal);
    return v;
  }

  async dispose(): Promise<void> {
    if (this.worker) {
      try {
        this.post({ type: "dispose" });
      } catch {
        /* ignore */
      }
      const w = this.worker;
      // Give the worker a moment to release the session, then make sure it is gone.
      window.setTimeout(() => w.terminate(), 500);
    }
    this.worker = null;
    this.failAll(new ProviderUnavailableError("disposed"));
    if (this.workerUrl) URL.revokeObjectURL(this.workerUrl);
    this.workerUrl = null;
  }
}

/** SPEC §5.3: threads need a SharedArrayBuffer that can be posted (Obsidian enables the feature flag). */
function sharedArrayBufferUsable(): boolean {
  if (typeof SharedArrayBuffer === "undefined") return false;
  try {
    new MessageChannel().port1.postMessage(new SharedArrayBuffer(1));
    return true;
  } catch {
    return false;
  }
}
