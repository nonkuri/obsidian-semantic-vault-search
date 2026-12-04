// OpenAI-compatible /v1/embeddings provider (SPEC §5.2). Sends note text to the configured API.

import { requestUrl } from "obsidian";
import {
  InputTooLongError,
  isInputTooLongResponse,
  normalizeVector,
  prefixesFor,
  ProviderUnavailableError,
  QueryTooLongError,
  throwIfAborted,
  type EmbeddingProvider,
  type InitProgress,
} from "./EmbeddingProvider";

const BATCH = 64;

export class OpenAICompatibleProvider implements EmbeddingProvider {
  readonly id = "openai-compatible";
  readonly maxInputChars = 8000;
  readonly requestBatchSize = BATCH;
  private _dimensions = 0;

  constructor(
    readonly modelId: string,
    private readonly baseUrl: string,
    private readonly apiKey: string | undefined,
  ) {}

  get dimensions(): number {
    return this._dimensions;
  }

  async init(onProgress?: (p: InitProgress) => void): Promise<void> {
    onProgress?.({ phase: "load", loaded: 0, total: 1 });
    const [v] = await this.raw(["dimension probe"]);
    this._dimensions = v.length;
    onProgress?.({ phase: "load", loaded: 1, total: 1 });
  }

  private async raw(input: string[], signal?: AbortSignal): Promise<Float32Array[]> {
    throwIfAborted(signal);
    const headers: Record<string, string> = {};
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    let r;
    try {
      r = await requestUrl({
        url: this.baseUrl.replace(/\/+$/, "") + "/embeddings",
        method: "POST",
        contentType: "application/json",
        headers,
        body: JSON.stringify({ model: this.modelId, input }),
        throw: false,
      });
    } catch (e) {
      throw new ProviderUnavailableError(`${this.baseUrl}: ${(e as Error).message}`);
    }
    throwIfAborted(signal);
    if (r.status >= 400) {
      const message = `HTTP ${r.status}: ${r.text?.slice(0, 300)}`;
      throw isInputTooLongResponse(r.status, r.text) ? new InputTooLongError(message) : new ProviderUnavailableError(message);
    }
    const data = (r.json as { data?: { index: number; embedding: number[] }[] }).data;
    if (!Array.isArray(data) || data.length !== input.length) throw new ProviderUnavailableError("unexpected response");
    return [...data].sort((a, b) => a.index - b.index).map((d) => normalizeVector(d.embedding));
  }

  async embedDocuments(texts: string[], signal?: AbortSignal): Promise<Float32Array[]> {
    const { passage } = prefixesFor(this.modelId);
    const out: Float32Array[] = [];
    for (let i = 0; i < texts.length; i += BATCH) {
      out.push(...(await this.raw(texts.slice(i, i + BATCH).map((t) => passage + t), signal)));
    }
    return out;
  }

  async embedQuery(text: string, signal?: AbortSignal): Promise<Float32Array> {
    const { query } = prefixesFor(this.modelId);
    try {
      return (await this.raw([query + text], signal))[0];
    } catch (e) {
      throw e instanceof InputTooLongError ? new QueryTooLongError() : e;
    }
  }

  async dispose(): Promise<void> {
    /* stateless */
  }
}
