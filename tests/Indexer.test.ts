import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OllamaProvider } from "../src/embedding/OllamaProvider";
import { TFile, requestUrl } from "obsidian";
import { Indexer, type IndexerDeps } from "../src/indexing/Indexer";
import { migrateSettings } from "../src/settings/settings";
import { IndexStorage } from "../src/store/IndexStorage";
import { VectorStore } from "../src/store/VectorStore";

vi.mock("obsidian", () => ({ requestUrl: vi.fn(), TFile: class {}, FileSystemAdapter: class {} }));
vi.mock("../src/embedding/TransformersProvider", () => ({ TransformersProvider: class {} }));

let ix: Indexer;
async function setup(includeTitle = true) {
  const s = migrateSettings({ chunker: { includeTitle }, indexScope: { rules: { "": "include" } } });
  const file = Object.assign(new TFile(), { path: "old.md", basename: "old", stat: { size: 2048, mtime: 1 } });
  const vault = { getName: () => "test", getAbstractFileByPath: () => file,
    getMarkdownFiles: () => [file], cachedRead: async () => "a".repeat(600) };
  ix = new Indexer({ app: { vault }, getSettings: () => s } as unknown as IndexerDeps);
  const embedDocuments = vi.fn(async (texts: string[]) => texts.map(() => new Float32Array([1])));
  ix.provider = { id: s.provider, modelId: s.transformersModelId, maxInputChars: 1000, dimensions: 1,
    embedDocuments, embedQuery: async () => new Float32Array([1]), init: async () => {}, dispose: async () => {} };
  ix.providerReady = true;
  ix.storage = new IndexStorage(await mkdtemp(join(tmpdir(), "svs-test-")));
  ix.store = new VectorStore(1);
  ix.manifest = await ix.storage.save(ix["manifestBase"](1), ix.store);
  ix.status = { kind: "ready" };
  ix.refreshFilters();
  const scan = async () => { await ix.reconcile(); await ix.queue.whenIdle(); };
  return { s, file, scan, embedDocuments };
}

afterEach(async () => {
  await ix.save();
  ix.queue.stop();
  await rm(ix.storage.dir, { recursive: true, force: true });
});

it("keeps the original model and chunk settings through pending work and save/reload", async () => {
  const { s, scan } = await setup();
  s.chunker.maxChars = 400;
  s.transformersModelId = "other";
  await scan();
  await ix.save();
  const loaded = (await ix.storage.load())!;
  expect(loaded.store.files.get("old.md")!.chunkIds).toHaveLength(1);
  expect(loaded.manifest.chunkerParams.maxChars).toBe(800);
  expect(ix.mismatchReasons(loaded.manifest)).toEqual(["reason.model", "reason.chunker"]);
});

it("rechecks unchanged files in both directions after a size limit change", async () => {
  const { s, scan } = await setup();
  for (const kb of [1, 2, 1]) {
    s.maxFileSizeKB = kb;
    await scan();
    expect(ix.store!.files.get("old.md")!.status).toBe(kb === 1 ? "skipped" : "indexed");
  }
});

it.each([true, false])("re-embeds only changed titles (includeTitle=%s)", async (title) => {
  const { file, scan, embedDocuments } = await setup(title);
  await scan();
  for (const path of ["folder/old.md", "folder/new.md"]) {
    const oldPath = file.path;
    file.path = path;
    file.basename = path.includes("new") ? "new" : "old";
    ix.queue.pushMany([{ kind: "rename", oldPath, path }]);
    await ix.queue.whenIdle();
    expect(embedDocuments).toHaveBeenCalledTimes(title && file.basename === "new" ? 2 : 1);
  }
  if (title) expect(embedDocuments.mock.calls[1][0][0]).toMatch(/^new\n/);
});

it("records input errors instead of accepting truncated Ollama documents", async () => {
  const { scan } = await setup();
  ix.provider = new OllamaProvider("model", "http://localhost");
  const request = vi.mocked(requestUrl);
  request.mockResolvedValueOnce({ status: 400, text: "input too long" } as Awaited<ReturnType<typeof requestUrl>>);
  request.mockResolvedValueOnce({ status: 200, json: { embeddings: [[1]] } } as Awaited<ReturnType<typeof requestUrl>>);
  await scan();
  expect(request.mock.calls[0][0]).toMatchObject({ body: expect.stringContaining('"truncate":false') });
  expect(ix.store!.files.get("old.md")).toMatchObject({ status: "failed", error: expect.stringContaining("input too long") });
});

it("stores a separate vector and preview for each refitted chunk", async () => {
  const { scan, embedDocuments } = await setup();
  ix.provider!.fitDocuments = async ([chunk]) => ["first", "last"].map((text, i) =>
    ({ ...chunk, text, embedText: "old\n" + text, startLine: i, endLine: i }));
  await scan();
  expect(embedDocuments.mock.calls[0][0]).toEqual(["old\nfirst", "old\nlast"]);
  expect([...ix.store!.chunks.values()].map((c) => [c.preview, c.startLine])).toEqual([["first", 0], ["last", 1]]);
});
