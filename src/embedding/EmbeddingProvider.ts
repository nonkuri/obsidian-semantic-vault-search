// Embedding provider abstraction (SPEC §5.1).

import { t } from "../i18n";
import type { ChunkOutput } from "../indexing/Chunker";

export interface InitProgress {
  phase: "download" | "load";
  loaded: number;
  total: number;
}

export interface EmbeddingProvider {
  readonly id: string;
  readonly modelId: string;
  /** Known after init(). 0 before. */
  readonly dimensions: number;
  readonly maxInputChars: number;
  init(onProgress?: (p: InitProgress) => void): Promise<void>;
  fitDocuments?(chunks: ChunkOutput[]): Promise<ChunkOutput[]>;
  /** Inputs per API request, so length retries don't repeat earlier requests. */
  readonly requestBatchSize?: number;
  embedDocuments(texts: string[], signal?: AbortSignal): Promise<Float32Array[]>;
  embedQuery(text: string, signal?: AbortSignal): Promise<Float32Array>;
  dispose(): Promise<void>;
}

/** Thrown when a local model has not been downloaded yet (or the user declined). */
export class ModelNotDownloadedError extends Error {
  constructor(readonly downloadBytes: number) {
    super("model not downloaded");
    this.name = "ModelNotDownloadedError";
  }
}

export class ProviderUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderUnavailableError";
  }
}

/** A document is longer than the model accepts: the caller splits it and tries again. */
export class InputTooLongError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InputTooLongError";
  }
}

/** A search query is longer than the model accepts. The message is shown to the user. */
export class QueryTooLongError extends Error {
  constructor() {
    super(t("error.queryTooLong"));
    this.name = "QueryTooLongError";
  }
}

/** HTTP errors that report an input over the model's context (Ollama, OpenAI-compatible servers). */
export function isInputTooLongResponse(status: number, text: string | undefined): boolean {
  return status >= 400 && /context length|context window|too long|too many tokens|maximum.{0,20}tokens/i.test(text ?? "");
}

export function abortError(): Error {
  const e = new Error("aborted");
  e.name = "AbortError";
  return e;
}

export function isAbortError(e: unknown): boolean {
  return e instanceof Error && e.name === "AbortError";
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
}

interface Prefixes {
  query: string;
  passage: string;
}

/**
 * Model-specific instruction prefixes, matched by substring of the lower-cased model id.
 * The first match wins, so more specific keys must come first (e.g. "ruri-v3" before "ruri").
 */
const PREFIX_TABLE: [string, Prefixes][] = [
  ["ruri-v3", { query: "検索クエリ: ", passage: "検索文書: " }],
  ["e5", { query: "query: ", passage: "passage: " }],
  ["nomic-embed", { query: "search_query: ", passage: "search_document: " }],
  ["mxbai-embed-large", { query: "Represent this sentence for searching relevant passages: ", passage: "" }],
  ["ruri", { query: "クエリ: ", passage: "文章: " }],
  ["snowflake-arctic-embed", { query: "Represent this sentence for searching relevant passages: ", passage: "" }],
];

export function prefixesFor(modelId: string): Prefixes {
  const id = modelId.toLowerCase();
  // bge-m3, OpenAI models etc. need no prefix.
  for (const [key, p] of PREFIX_TABLE) if (id.includes(key)) return p;
  return { query: "", passage: "" };
}

export function normalizeVector(v: ArrayLike<number>): Float32Array {
  const out = Float32Array.from(v);
  let s = 0;
  for (let i = 0; i < out.length; i++) s += out[i] * out[i];
  const n = Math.sqrt(s);
  if (n > 0) for (let i = 0; i < out.length; i++) out[i] /= n;
  return out;
}
