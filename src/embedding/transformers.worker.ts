/// <reference lib="webworker" />
// Web Worker that runs Transformers.js (onnxruntime-web, WASM backend).
// It never touches the network: model files are requested from the main thread through a
// custom cache bridge (env.customCache), and the ORT .wasm binary is passed in at init.
// See docs/spike-report.md for why this approach was chosen.

import { env, pipeline, type FeatureExtractionPipeline } from "@huggingface/transformers";
import { fitChunks } from "./inputLimit";
import type { MainToWorker, Priority, WorkerToMain } from "./workerProtocol";
// Emscripten glue (ort-wasm-simd-threaded.mjs, ~20 KB) inlined at build time. ORT imports it
// dynamically; we hand it over as a Blob URL so nothing is loaded from a CDN.
import ortGlue from "virtual:ort-glue";

const ctx = self as unknown as DedicatedWorkerGlobalScope;

function post(msg: WorkerToMain, transfer: Transferable[] = []): void {
  ctx.postMessage(msg, transfer);
}

// ---- custom cache bridge -------------------------------------------------------------

let nextReqId = 1;
const pendingFiles = new Map<number, (data: ArrayBuffer | null) => void>();

function requestFile(key: string): Promise<ArrayBuffer | null> {
  const reqId = nextReqId++;
  return new Promise((resolve) => {
    pendingFiles.set(reqId, resolve);
    post({ type: "file-request", reqId, key });
  });
}

const customCache = {
  async match(request: string | Request): Promise<Response | undefined> {
    const key = typeof request === "string" ? request : request.url;
    const data = await requestFile(key);
    if (!data) return undefined;
    return new Response(data, {
      status: 200,
      headers: { "content-length": String(data.byteLength) },
    });
  },
  async put(): Promise<void> {
    // Files are written by the main thread (modelStore); nothing to do here.
  },
};

// Remote downloads are disabled. "Local" models are enabled only so that Transformers.js
// accepts the configuration; every lookup is answered by customCache first, and a cache miss
// falls through to a fetch of LOCAL_PREFIX that cannot succeed (no network access happens).
env.allowRemoteModels = false;
env.allowLocalModels = true;
env.localModelPath = "/models/";
env.useBrowserCache = false;
env.useFSCache = false;
env.useCustomCache = true;
env.customCache = customCache;

// ---- task queue (query embeddings first) --------------------------------------------

interface Task {
  id: number;
  texts: string[];
  priority: Priority;
  seq: number;
}

/** The parts of Transformers.js' ONNX Runtime settings this worker sets. */
interface OnnxWasmEnv {
  wasm: { wasmPaths?: unknown; wasmBinary?: ArrayBuffer; numThreads?: number; proxy?: boolean };
}

/** A Transformers.js download progress event (only the fields used here). */
interface ProgressInfo {
  status?: string;
  file?: string;
  loaded?: number;
  total?: number;
}

let extractor: FeatureExtractionPipeline | null = null;
function fits(input: string): boolean {
  if (!extractor) throw new Error("model not initialized");
  const { tokenizer, model } = extractor;
  const limits = [tokenizer.model_max_length as unknown, model.config.max_position_embeddings as unknown]
    .filter((n): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0);
  if (!limits.length) throw new Error("Missing model token limit");
  return tokenizer.encode(input, { add_special_tokens: true }).length <= Math.min(...limits);
}

let seq = 0;
const queue: Task[] = [];
const cancelled = new Set<number>();
let running = false;

function enqueue(task: Task): void {
  queue.push(task);
  // high priority first, FIFO within the same priority
  queue.sort((a, b) => (a.priority === b.priority ? a.seq - b.seq : a.priority === "high" ? -1 : 1));
  void pump();
}

async function pump(): Promise<void> {
  if (running) return;
  running = true;
  try {
    while (queue.length > 0) {
      const task = queue.shift() as Task;
      if (cancelled.delete(task.id)) {
        post({ type: "error", id: task.id, message: "aborted", aborted: true });
        continue;
      }
      if (!extractor) {
        post({ type: "error", id: task.id, message: "model not initialized" });
        continue;
      }
      try {
        const t0 = performance.now();
        if (task.priority === "high" && !task.texts.every(fits)) {
          post({ type: "error", id: task.id, message: "Query exceeds model token limit", queryTooLong: true });
          continue;
        }
        const out = await extractor(task.texts, { pooling: "mean", normalize: true });
        const dims = out.dims[out.dims.length - 1];
        const data = out.data as Float32Array;
        const vectors: Float32Array[] = [];
        for (let i = 0; i < task.texts.length; i++) {
          vectors.push(data.slice(i * dims, (i + 1) * dims));
        }
        out.dispose?.();
        post(
          { type: "result", id: task.id, vectors, ms: performance.now() - t0 },
          vectors.map((v) => v.buffer),
        );
      } catch (e) {
        post({ type: "error", id: task.id, message: e instanceof Error ? e.message : String(e) });
      }
    }
  } finally {
    running = false;
  }
}

// Surface otherwise-silent failures (e.g. inside ORT initialization) to the main thread.
ctx.addEventListener("unhandledrejection", (ev: PromiseRejectionEvent) => {
  const r: unknown = ev.reason;
  post({ type: "error", id: -1, message: r instanceof Error ? `${r.message}
${r.stack ?? ""}` : String(r) });
});

// ---- message handling ---------------------------------------------------------------

ctx.onmessage = async (ev: MessageEvent<MainToWorker>) => {
  const msg = ev.data;
  switch (msg.type) {
    case "fit":
      try {
        post({ type: "fitted", id: msg.id, chunks: fitChunks(msg.chunks, (text) => fits(msg.prefix + text)) });
      } catch (e) {
        post({ type: "error", id: msg.id, message: (e as Error).message });
      }
      break;
    case "file-response": {
      const resolve = pendingFiles.get(msg.reqId);
      pendingFiles.delete(msg.reqId);
      resolve?.(msg.data);
      break;
    }
    case "init": {
      try {
        const t0 = performance.now();
        const onnx = env.backends.onnx as unknown as OnnxWasmEnv;
        // Transformers.js points wasmPaths at jsDelivr by default. Replace it with the inlined
        // glue module; wasmBinary (downloaded and verified by the main thread) avoids any fetch.
        onnx.wasm.wasmPaths = {
          mjs: URL.createObjectURL(new Blob([ortGlue], { type: "text/javascript" })),
        };
        onnx.wasm.wasmBinary = msg.wasmBinary;
        onnx.wasm.numThreads = msg.numThreads;
        onnx.wasm.proxy = false;
        // Cast: the overloaded pipeline() signature is too complex for the type checker.
        const makePipeline = pipeline as unknown as (task: string, model: string, opts: object) => Promise<FeatureExtractionPipeline>;
        extractor = (await makePipeline("feature-extraction", msg.modelId, {
          dtype: msg.dtype,
          device: "wasm",
          progress_callback: (p: ProgressInfo | null | undefined) => {
            if (p && p.status === "progress") {
              post({ type: "progress", file: String(p.file), loaded: p.loaded ?? 0, total: p.total ?? 0 });
            }
          },
        }));
        const probe = await extractor(["probe"], { pooling: "mean", normalize: true });
        const dimensions = probe.dims[probe.dims.length - 1];
        post({ type: "ready", id: msg.id, dimensions, loadMs: performance.now() - t0 });
      } catch (e) {
        post({ type: "error", id: msg.id, message: e instanceof Error ? e.message : String(e) });
      }
      break;
    }
    case "embed":
      enqueue({ id: msg.id, texts: msg.texts, priority: msg.priority, seq: seq++ });
      break;
    case "cancel":
      if (queue.some((t) => t.id === msg.id)) cancelled.add(msg.id);
      break;
    case "dispose":
      try {
        await extractor?.dispose();
      } catch {
        /* ignore */
      }
      extractor = null;
      ctx.close();
      break;
  }
};
