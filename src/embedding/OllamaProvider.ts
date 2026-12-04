// Ollama /api/embed provider (SPEC §5.2).

import { requestUrl } from "obsidian";
import {
  normalizeVector,
  prefixesFor,
  ProviderUnavailableError,
  throwIfAborted,
  type EmbeddingProvider,
  type InitProgress,
} from "./EmbeddingProvider";

const BATCH = 16;

export class OllamaProvider implements EmbeddingProvider {
  readonly id = "ollama";
  readonly maxInputChars = 4000;
  private _dimensions = 0;
  private legacy = false; // Ollama < 0.3 only has /api/embeddings

  constructor(
    readonly modelId: string,
    private readonly baseUrl: string,
  ) {}

  get dimensions(): number {
    return this._dimensions;
  }

  private url(p: string): string {
    return this.baseUrl.replace(/\/+$/, "") + p;
  }

  async init(onProgress?: (p: InitProgress) => void): Promise<void> {
    onProgress?.({ phase: "load", loaded: 0, total: 1 });
    const [v] = await this.raw(["dimension probe"]);
    this._dimensions = v.length;
    onProgress?.({ phase: "load", loaded: 1, total: 1 });
  }

  private async raw(input: string[], signal?: AbortSignal): Promise<Float32Array[]> {
    throwIfAborted(signal);
    if (!this.legacy) {
      let r;
      try {
        r = await requestUrl({
          url: this.url("/api/embed"),
          method: "POST",
          contentType: "application/json",
          body: JSON.stringify({ model: this.modelId, input, truncate: false }),
          throw: false,
        });
      } catch (e) {
        throw new ProviderUnavailableError(`Ollama (${this.baseUrl}): ${(e as Error).message}`);
      }
      throwIfAborted(signal);
      if (r.status === 404 && !/model/i.test(r.text ?? "")) {
        this.legacy = true;
      } else if (r.status >= 400) {
        throw new ProviderUnavailableError(`Ollama HTTP ${r.status}: ${r.text?.slice(0, 300)}`);
      } else {
        const emb = (r.json as { embeddings?: number[][] }).embeddings;
        if (!Array.isArray(emb) || emb.length !== input.length) throw new ProviderUnavailableError("unexpected response from Ollama");
        return emb.map(normalizeVector);
      }
    }
    const out: Float32Array[] = [];
    for (const prompt of input) {
      throwIfAborted(signal);
      const r = await requestUrl({
        url: this.url("/api/embeddings"),
        method: "POST",
        contentType: "application/json",
        body: JSON.stringify({ model: this.modelId, prompt }),
        throw: false,
      });
      if (r.status >= 400) throw new ProviderUnavailableError(`Ollama HTTP ${r.status}: ${r.text?.slice(0, 300)}`);
      out.push(normalizeVector((r.json as { embedding: number[] }).embedding));
    }
    return out;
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
    return (await this.raw([query + text], signal))[0];
  }

  async dispose(): Promise<void> {
    /* stateless */
  }
}
