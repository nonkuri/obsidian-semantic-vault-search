import { expect, it, vi } from "vitest";
import type { MainToWorker, WorkerToMain } from "../src/embedding/workerProtocol";

vi.mock("virtual:ort-glue", () => ({ default: "" }));
vi.mock("@huggingface/transformers", () => ({
  env: { backends: { onnx: { wasm: {} } } },
  pipeline: async () => Object.assign(async () => ({ dims: [1, 1] }), {
    tokenizer: {
      model_max_length: 12,
      encode: (input: string, opts: { add_special_tokens: boolean }) =>
        Array.from(input + (opts.add_special_tokens ? "[]" : "")),
    },
    model: { config: { max_position_embeddings: 10 } },
  }),
}));

it("checks prefixes and special tokens against the smaller limit in the worker", async () => {
  const messages: WorkerToMain[] = [];
  const worker = {
    addEventListener: vi.fn(),
    postMessage: (message: WorkerToMain) => messages.push(message),
    onmessage: async (_event: { data: MainToWorker }) => {},
  };
  vi.stubGlobal("self", worker);
  const blob = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test");
  try {
    await import("../src/embedding/transformers.worker");
    const send = (data: MainToWorker) => worker.onmessage({ data });
    await send({ type: "init", id: 1, modelId: "test", dtype: "q8", wasmBinary: new ArrayBuffer(0), numThreads: 1 });
    expect(messages.pop()?.type).toBe("ready");
    // 2 prefix + 2 metadata + 5 body + 2 special = 11 tokens.
    await send({ type: "fit", id: 2, prefix: "p:", chunks: [
      { text: "あいうえお", embedText: "題\nあいうえお", headingPath: [], startLine: 0, endLine: 0 },
    ] });
    expect(messages.pop()).toMatchObject({ type: "fitted", chunks: [{ text: "あい" }, { text: "うえお" }] });
    await send({ type: "embed", id: 3, texts: ["123456789"], priority: "high" });
    expect(messages.pop()).toMatchObject({ type: "error", message: expect.stringContaining("token limit") as string });
  } finally {
    blob.mockRestore();
    vi.unstubAllGlobals();
  }
});
