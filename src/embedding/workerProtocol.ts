import type { ChunkOutput } from "../indexing/Chunker";
// Message protocol between TransformersProvider (main thread) and transformers.worker.ts.

export type Priority = "high" | "low";

export type MainToWorker =
  | {
      type: "init";
      id: number;
      modelId: string;
      dtype: string;
      wasmBinary: ArrayBuffer;
      numThreads: number;
    }
  | { type: "fit"; id: number; chunks: ChunkOutput[]; prefix: string }
  | { type: "embed"; id: number; texts: string[]; priority: Priority }
  | { type: "cancel"; id: number }
  | { type: "file-response"; reqId: number; data: ArrayBuffer | null }
  | { type: "dispose" };

export type WorkerToMain =
  | { type: "file-request"; reqId: number; key: string }
  | { type: "progress"; file: string; loaded: number; total: number }
  | { type: "ready"; id: number; dimensions: number; loadMs: number }
  | { type: "fitted"; id: number; chunks: ChunkOutput[] }
  | { type: "result"; id: number; vectors: Float32Array[]; ms: number }
  | { type: "error"; id: number; message: string; aborted?: boolean; queryTooLong?: boolean };
