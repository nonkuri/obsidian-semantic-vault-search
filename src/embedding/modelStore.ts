// Download and cache model files and the ONNX Runtime .wasm in INDEX_ROOT/models (SPEC §5.3).
// Files are fetched with Obsidian's requestUrl, in ranged pieces so progress can be reported.

import { createHash } from "crypto";
import { promises as fs } from "fs";
import * as path from "path";
import { requestUrl } from "obsidian";
import { throwIfAborted } from "./EmbeddingProvider";

export interface ModelFile {
  /** Path relative to the model's directory, "/"-separated. */
  path: string;
  url: string;
  size: number;
  sha256?: string;
}

export interface ModelSpec {
  /** Directory under models/, "/"-separated (e.g. "sirasagi62/ruri-v3-30m-ONNX"). */
  dir: string;
  files: ModelFile[];
}

const hf = (repo: string, rev: string, file: string) => `https://huggingface.co/${repo}/resolve/${rev}/${file}`;

/** Pinned presets (revision + SHA-256). See docs/spike-report.md and docs/decisions.md D-013. */
const PRESETS: Record<string, { rev: string; files: [string, number, string][] }> = {
  // ONNX conversions of cl-nagoya/ruri-v3-* (Apache-2.0). No official ONNX build exists, and
  // onnx-community/ruri-v3-30m-ONNX lacks tokenizer files, so these third-party builds are pinned.
  "sirasagi62/ruri-v3-30m-ONNX": {
    rev: "cdf9391f1ff2198daa8f63f7ccf97d7b3e7415a0",
    files: [
      ["config.json", 1341, "a143b0ad14d6fe08c1d783e0d70f1e64c0276884bc69afb1b3fbd9d688e335d2"],
      ["tokenizer_config.json", 3779, "34004511993472f15c7202074284c57788c161fb6567de164b8e0c0266f155e4"],
      ["special_tokens_map.json", 968, "30bf8256f9a1eb3287af2a9b7940465e29a38aad4a459a3e773bb3a14bd34c0f"],
      ["tokenizer.json", 6724873, "0a94ac9a0a02c067bdef25b72ae9f4ee33f48f552e55988d444f6d25eeb1d062"],
      ["onnx/model_quantized.onnx", 37142404, "3d374a6245afef3c1710f942b25aad6b341504ba13fc82a85a844eb37b33120d"],
    ],
  },
  "sirasagi62/ruri-v3-130m-ONNX": {
    rev: "8c13617ef68a165a9a893cbc153e0fc9b3aaf6e9",
    files: [
      ["config.json", 1342, "b792f92249673d6f892cf01a3c256e8635edb2871ef1a14a11437ba590335472"],
      ["tokenizer_config.json", 3779, "34004511993472f15c7202074284c57788c161fb6567de164b8e0c0266f155e4"],
      ["special_tokens_map.json", 968, "30bf8256f9a1eb3287af2a9b7940465e29a38aad4a459a3e773bb3a14bd34c0f"],
      ["tokenizer.json", 6724873, "0a94ac9a0a02c067bdef25b72ae9f4ee33f48f552e55988d444f6d25eeb1d062"],
      ["onnx/model_quantized.onnx", 133302950, "36809816cdf6195b01fb6acf4526c0c1c90f60c9961a22b6ea9970d055541a43"],
    ],
  },
  "Xenova/multilingual-e5-small": {
    rev: "761b726dd34fb83930e26aab4e9ac3899aa1fa78",
    files: [
      ["config.json", 658, "cb99455288675345e1a4f411438d5d0adbba5fbd3a67ea4fb03c015433b996c1"],
      ["tokenizer_config.json", 443, "a1d6bc8734a6f635dc158508bef000f8e2e5a759c7d92f984b2c86e5ff53425b"],
      ["special_tokens_map.json", 167, "d05497f1da52c5e09554c0cd874037a083e1dc1b9cfd48034d1c717f1afc07a7"],
      ["tokenizer.json", 17082730, "0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39"],
      ["onnx/model_quantized.onnx", 118308185, "f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193"],
    ],
  },
  "Xenova/multilingual-e5-base": {
    rev: "1ec9243030a27d1a115d5c340572074c125b58b2",
    files: [
      ["config.json", 686, "4c27930e59106027abab56f7531c1fa6b14bbf31e8229ec36d68affa4e869bcd"],
      ["tokenizer_config.json", 418, "efb5c0d09722e5fe59a462cd2a9976ee216d55b037597d997cd3fe833216da15"],
      ["special_tokens_map.json", 280, "06e405a36dfe4b9604f484f6a1e619af1a7f7d09e34a8555eb0b77b66318067f"],
      ["tokenizer.json", 17082660, "62c24cdc13d4c9952d63718d6c9fa4c287974249e16b7ade6d5a85e7bbb75626"],
      ["onnx/model_quantized.onnx", 278647662, "df7a9a29309e3ad491e1783adf8baee710262cc06079c7cbab63c630277fac94"],
    ],
  },
};

export const PRESET_MODEL_IDS = Object.keys(PRESETS);

/** Must match the onnxruntime-web version bundled into the worker (checked by a unit test). */
export const ORT_VERSION = "1.22.0-dev.20250409-89f8206ba4";
export const ORT_WASM_FILE = "ort-wasm-simd-threaded.wasm";
export const ORT_WASM_SHA256 = "f061472c6e77d6d50d079aacdc0ff9b63fee287ddd2cbf46cf62438d3891de2b";
export const ORT_WASM_SIZE = 11133407;

export const RUNTIME_SPEC: ModelSpec = {
  dir: `onnxruntime-web/${ORT_VERSION}`,
  files: [
    {
      path: ORT_WASM_FILE,
      url: `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VERSION}/dist/${ORT_WASM_FILE}`,
      size: ORT_WASM_SIZE,
      sha256: ORT_WASM_SHA256,
    },
  ],
};

/** Files a custom (non-preset) Hugging Face model must provide. */
const CUSTOM_FILES = ["config.json", "tokenizer_config.json", "tokenizer.json", "onnx/model_quantized.onnx"];

const CHUNK_BYTES = 16 * 1024 * 1024;

function header(headers: Record<string, string>, name: string): string | undefined {
  const n = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === n) return v;
  return undefined;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export class ModelStore {
  constructor(readonly modelsDir: string) {}

  isPreset(modelId: string): boolean {
    return modelId in PRESETS;
  }

  async specFor(modelId: string): Promise<ModelSpec> {
    const preset = PRESETS[modelId];
    if (preset) {
      return {
        dir: modelId,
        files: preset.files.map(([p, size, sha256]) => ({ path: p, url: hf(modelId, preset.rev, p), size, sha256 })),
      };
    }
    if (!/^[\w.-]+\/[\w.-]+$/.test(modelId)) throw new Error(`invalid Hugging Face model id: ${modelId}`);
    // Custom model: sizes from HEAD requests, no pinned hash.
    const files: ModelFile[] = [];
    for (const p of CUSTOM_FILES) {
      const url = hf(modelId, "main", p);
      let size = 0;
      try {
        const r = await requestUrl({ url, method: "HEAD", throw: false });
        size = Number(header(r.headers, "x-linked-size") ?? header(r.headers, "content-length") ?? 0) || 0;
        if (r.status >= 400) throw new Error(`HTTP ${r.status} for ${p}`);
      } catch (e) {
        throw new Error(`${modelId}: ${(e as Error).message}`);
      }
      files.push({ path: p, url, size });
    }
    return { dir: modelId, files };
  }

  filePath(spec: ModelSpec, rel: string): string {
    return path.join(this.modelsDir, ...spec.dir.split("/"), ...rel.split("/"));
  }

  /** Files that are missing or have the wrong size. */
  async missing(spec: ModelSpec): Promise<ModelFile[]> {
    const out: ModelFile[] = [];
    for (const f of spec.files) {
      try {
        const st = await fs.stat(this.filePath(spec, f.path));
        if (f.size > 0 && st.size !== f.size) out.push(f);
      } catch {
        out.push(f);
      }
    }
    return out;
  }

  async diskSize(spec: ModelSpec): Promise<number> {
    let total = 0;
    for (const f of spec.files) {
      try {
        total += (await fs.stat(this.filePath(spec, f.path))).size;
      } catch {
        /* missing */
      }
    }
    return total;
  }

  async read(spec: ModelSpec, rel: string): Promise<ArrayBuffer | null> {
    try {
      const buf = await fs.readFile(this.filePath(spec, rel));
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
    } catch {
      return null;
    }
  }

  /** Download files sequentially; verifies size and (when pinned) SHA-256, then renames into place. */
  async download(
    spec: ModelSpec,
    files: ModelFile[],
    onProgress?: (loaded: number, total: number, file: string) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const total = files.reduce((s, f) => s + f.size, 0);
    let done = 0;
    for (const f of files) {
      const dest = this.filePath(spec, f.path);
      await fs.mkdir(path.dirname(dest), { recursive: true });
      const part = `${dest}.part`;
      await fs.rm(part, { force: true });
      const hash = createHash("sha256");
      let offset = 0;
      let expected = f.size;
      const handle = await fs.open(part, "w");
      try {
        for (;;) {
          throwIfAborted(signal);
          const end = expected > 0 ? Math.min(offset + CHUNK_BYTES, expected) - 1 : offset + CHUNK_BYTES - 1;
          const r = await requestUrl({ url: f.url, headers: { Range: `bytes=${offset}-${end}` }, throw: false });
          if (r.status !== 200 && r.status !== 206) throw new Error(`HTTP ${r.status} for ${f.path}`);
          const bytes = new Uint8Array(r.arrayBuffer);
          if (r.status === 200) {
            // Server ignored the range: this is the whole file.
            if (offset !== 0) throw new Error(`range requests not supported for ${f.path}`);
            await handle.write(bytes);
            hash.update(bytes);
            offset = bytes.byteLength;
            onProgress?.(done + offset, total, f.path);
            break;
          }
          const cr = header(r.headers, "content-range"); // "bytes a-b/total"
          const m = cr ? /\/(\d+)\s*$/.exec(cr) : null;
          if (m) expected = Number(m[1]);
          await handle.write(bytes);
          hash.update(bytes);
          offset += bytes.byteLength;
          onProgress?.(done + offset, total, f.path);
          if (bytes.byteLength === 0 || (expected > 0 && offset >= expected)) break;
        }
      } finally {
        await handle.close();
      }
      if (f.size > 0 && offset !== f.size) {
        await fs.rm(part, { force: true });
        throw new Error(`size mismatch for ${f.path}: ${offset} != ${f.size}`);
      }
      const digest = hash.digest("hex");
      if (f.sha256 && digest !== f.sha256) {
        await fs.rm(part, { force: true });
        throw new Error(`SHA-256 mismatch for ${f.path}`);
      }
      await fs.rename(part, dest);
      done += f.size || offset;
    }
  }
}
