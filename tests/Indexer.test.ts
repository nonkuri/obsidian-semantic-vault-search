import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QueryTooLongError } from "../src/embedding/EmbeddingProvider";
import { OllamaProvider } from "../src/embedding/OllamaProvider";
import { OpenAICompatibleProvider } from "../src/embedding/OpenAICompatibleProvider";
import { t } from "../src/i18n";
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
  const confirm = vi.fn(async () => true);
  const notice = vi.fn();
  ix = new Indexer({ app: { vault }, getSettings: () => s, confirm, notice } as unknown as IndexerDeps);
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
  return { s, file, scan, embedDocuments, confirm, notice };
}

afterEach(async () => {
  vi.useRealTimers();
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

it("labels a record invalidated by a title change", async () => {
  const { file, scan } = await setup();
  await scan();
  ix.providerReady = false; // the re-embedding cannot run yet
  Object.assign(file, { path: "new.md", basename: "new" });
  ix.queue.pushMany([{ kind: "rename", oldPath: "old.md", path: "new.md" }]);
  await vi.waitFor(() => expect(ix.store!.files.get("new.md")).toMatchObject({ status: "failed", error: expect.stringContaining("renamed") as string }));
  ix.queue.clear();
});

type Response = Awaited<ReturnType<typeof requestUrl>>;
const ok = (n: number) => ({ status: 200, json: { embeddings: Array.from({ length: n }, () => [1]) } }) as Response;

it("halves documents the server reports as over its context instead of truncating them", async () => {
  const { scan } = await setup();
  ix.provider = new OllamaProvider("model", "http://localhost");
  const request = vi.mocked(requestUrl);
  request.mockReset();
  request.mockResolvedValueOnce({ status: 400, text: '{"error":"the input length exceeds the context length"}' } as Response);
  request.mockResolvedValue(ok(1));
  await scan();
  expect(request.mock.calls[0][0]).toMatchObject({ body: expect.stringContaining('"truncate":false') as string });
  const halves = request.mock.calls.slice(1).map((c) => (JSON.parse((c[0] as { body: string }).body) as { input: string[] }).input[0]);
  expect(halves).toEqual(["old\n" + "a".repeat(300), "old\n" + "a".repeat(300)]);
  expect(ix.store!.files.get("old.md")).toMatchObject({ status: "indexed", chunkIds: [expect.any(Number), expect.any(Number)] });
});

it.each(["ollama", "openai"])("retries only the rejected %s request and keeps chunk order", async (api) => {
  const { scan } = await setup();
  ix.provider = api === "ollama" ? new OllamaProvider("model", "http://localhost")
    : new OpenAICompatibleProvider("model", "http://localhost", undefined);
  const first = Array.from({ length: api === "ollama" ? 16 : 64 }, (_, i) => String(i));
  ix.provider.fitDocuments = async ([chunk]) => [...first, "tail", "abcd"].map((text) => ({ ...chunk, text, embedText: text }));
  const calls: string[][] = [];
  vi.mocked(requestUrl).mockReset().mockImplementation((req) => {
    const input = (JSON.parse((req as { body: string }).body) as { input: string[] }).input;
    calls.push(input);
    const response = input.includes("abcd") ? { status: 400, text: "input too long" }
      : api === "ollama" ? ok(input.length) : { status: 200, json: { data: input.map((_, index) => ({ index, embedding: [1] })) } };
    return Promise.resolve(response) as ReturnType<typeof requestUrl>;
  });
  await scan();
  expect(calls).toEqual([first, ["tail", "abcd"], ["tail"], ["abcd"], ["ab"], ["cd"]]);
  expect([...ix.store!.chunks.values()].map((c) => c.preview)).toEqual([...first, "tail", "ab", "cd"]);
});

it("records other server errors and reports long queries in the user's language", async () => {
  const { scan } = await setup();
  ix.provider = new OllamaProvider("model", "http://localhost");
  const request = vi.mocked(requestUrl);
  request.mockReset();
  request.mockResolvedValueOnce({ status: 400, text: "invalid input" } as Response);
  request.mockResolvedValueOnce(ok(1)); // health check
  await scan();
  expect(request).toHaveBeenCalledTimes(2);
  expect(ix.store!.files.get("old.md")).toMatchObject({ status: "failed", error: expect.stringContaining("invalid input") as string });
  request.mockResolvedValueOnce({ status: 400, text: "input length exceeds the context length" } as Response);
  await expect(ix.embedQuery("long")).rejects.toBeInstanceOf(QueryTooLongError);
});

it("keeps the previous index when a rebuild cannot write to disk", async () => {
  const { scan, notice } = await setup();
  await scan();
  const before = ix.store;
  vi.spyOn(ix.storage, "backup").mockImplementation(async () => {
    await rename(ix.storage.file("vectors.f32"), ix.storage.file("vectors.f32.bak"));
    throw new Error("EBUSY: resource busy");
  });
  await ix.rebuild();
  expect(ix.status.kind).toBe("ready");
  expect(ix.store).toBe(before);
  expect(notice).toHaveBeenCalledWith(expect.stringContaining("EBUSY"), 10000);
  const loaded = (await ix.storage.load())!;
  expect(loaded.store.files.get("old.md")).toMatchObject({ status: "indexed" });
});

it.each(["rebuild", "resume"])("keeps the backup if the final %s save fails and cleans up after recovery", async (mode) => {
  const { scan, notice } = await setup();
  await scan();
  await ix.save();
  const save = ix.storage.save.bind(ix.storage);
  if (mode === "resume") {
    await ix.storage.backup();
    ix.store = new VectorStore(1);
    ix.manifest = await save(ix.manifest!, ix.store);
  }
  const spy = vi.spyOn(ix.storage, "save").mockImplementation(async (base, store) => {
    if (store.files.size) throw new Error("ENOSPC");
    return save(base, store);
  });
  if (mode === "resume") await ix.evaluateIndex();
  else await ix.rebuild();
  await vi.waitFor(() => expect(notice).toHaveBeenCalledWith(t("notice.indexSaveFailed"), 10000));
  expect(notice).not.toHaveBeenCalledWith(t("notice.indexDone", { count: 1 }));
  expect(await ix.storage.hasBackup()).toBe(true);
  spy.mockRestore();
  await ix.evaluateIndex();
  await ix.queue.whenIdle();
  await ix["saving"];
  expect(await ix.storage.hasBackup()).toBe(false);
  expect((await ix.storage.load())!.store.files.get("old.md")?.status).toBe("indexed");
});

it("does not touch the index when the settings stop matching during the confirmation", async () => {
  const { s, scan, confirm } = await setup();
  await scan();
  await ix.save();
  const backup = vi.spyOn(ix.storage, "backup");
  confirm.mockImplementationOnce(async () => {
    s.transformersModelId = "other";
    return true;
  });
  await ix.rebuild();
  expect(backup).not.toHaveBeenCalled();
  expect(ix.status).toEqual({ kind: "needs-rebuild", reasons: ["reason.model"] });
  expect((await ix.storage.load())!.store.files.get("old.md")).toMatchObject({ status: "indexed" });
});

it("keeps the index of the previous model and reuses it when switching back", async () => {
  const { s, file, scan, embedDocuments, notice } = await setup();
  await scan();
  await ix.save();
  const first = ix.provider!;
  const original = s.transformersModelId;
  const use = (modelId: string) => {
    s.transformersModelId = modelId;
    ix.provider = { ...first, modelId };
  };
  const settle = async () => {
    await ix.queue.whenIdle();
    await ix["saving"];
  };

  use("other");
  await ix.evaluateIndex();
  expect(ix.status).toEqual({ kind: "needs-rebuild", reasons: ["reason.model"] });
  await ix.rebuild();
  await settle();
  expect(ix.manifest!.modelId).toBe("other");
  expect(embedDocuments).toHaveBeenCalledTimes(2);
  expect((await ix.storage.listSaved()).map((x) => x.manifest.modelId)).toEqual([original]);

  file.stat.mtime = 2; // touched, same text: no new embedding
  use(original);
  await ix.evaluateIndex();
  await settle();
  expect(ix.status.kind).toBe("ready");
  expect(ix.manifest!.modelId).toBe(original);
  expect(ix.store!.files.get("old.md")).toMatchObject({ status: "indexed", mtime: 2 });
  expect(embedDocuments).toHaveBeenCalledTimes(2);
  expect(notice).toHaveBeenCalledWith(t("notice.savedIndexRestored", { model: original }), 10000);
  expect((await ix.storage.listSaved()).map((x) => x.manifest.modelId)).toEqual(["other"]);
  const loaded = (await ix.storage.load())!;
  expect(loaded.manifest).toMatchObject({ formatVersion: 1, modelId: original }); // still readable by 0.1.0
});

it("keeps the previous model's index active when the new one cannot be written", async () => {
  const { s, scan, notice } = await setup();
  await scan();
  await ix.save();
  const save = ix.storage.save.bind(ix.storage);
  vi.spyOn(ix.storage, "save").mockImplementation(async (base, store) => {
    if (base.modelId === "other") throw new Error("ENOSPC");
    return save(base, store);
  });
  s.transformersModelId = "other";
  ix.provider = { ...ix.provider!, modelId: "other" };
  await ix.rebuild();
  expect(notice).toHaveBeenCalledWith(expect.stringContaining("ENOSPC"), 10000);
  expect((await ix.storage.load())!.store.files.get("old.md")).toMatchObject({ status: "indexed" });
  expect(await ix.storage.listSaved()).toEqual([]);
});

it("asks for a rebuild when the model behind the same name changed", async () => {
  const { scan } = await setup();
  await scan();
  delete ix.manifest!.probe; // an index from 0.1.0
  await ix.evaluateIndex();
  expect(ix.status.kind).toBe("ready");
  await ix.save();
  expect((await ix.storage.load())!.manifest.probe).toEqual([1]);
  ix.provider = { ...ix.provider!, embedQuery: async () => new Float32Array([-1]) };
  await ix.evaluateIndex();
  expect(ix.status).toEqual({ kind: "needs-rebuild", reasons: ["reason.modelChanged"] });
});

it("stores a separate vector and preview for each refitted chunk", async () => {
  const { scan, embedDocuments } = await setup();
  ix.provider!.fitDocuments = async ([chunk]) => ["first", "last"].map((text, i) =>
    ({ ...chunk, text, embedText: "old\n" + text, startLine: i, endLine: i }));
  await scan();
  expect(embedDocuments.mock.calls[0][0]).toEqual(["old\nfirst", "old\nlast"]);
  expect([...ix.store!.chunks.values()].map((c) => [c.preview, c.startLine])).toEqual([["first", 0], ["last", 1]]);
});

const fakeTimers = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

it("resumes indexing stopped by an unreachable provider once it answers again", async () => {
  const { embedDocuments } = await setup();
  let up = false;
  const reach = () => { if (!up) throw new Error("ECONNREFUSED"); };
  embedDocuments.mockImplementation(async (texts: string[]) => { reach(); return texts.map(() => new Float32Array([1])); });
  ix.provider!.embedQuery = async () => { reach(); return new Float32Array([1]); };
  fakeTimers();
  await ix.reconcile();
  await vi.waitFor(() => expect(ix.queue.blocked).toBe(true));
  await vi.advanceTimersByTimeAsync(30_000);
  expect(ix.queue.blocked).toBe(true); // still down: waits longer
  up = true;
  await vi.advanceTimersByTimeAsync(60_000);
  await ix.queue.whenIdle();
  expect(ix.store!.files.get("old.md")).toMatchObject({ status: "indexed" });
});

it("reads notes again once Google Drive serves them, without a full pass while it does not", async () => {
  const { embedDocuments } = await setup();
  let online = false;
  const cachedRead = vi.fn(async () => {
    if (!online) throw Object.assign(new Error("offline"), { code: "EIO" });
    return "a".repeat(600);
  });
  (ix.app.vault as unknown as { cachedRead: typeof cachedRead }).cachedRead = cachedRead;
  fakeTimers();
  await ix.reconcile();
  await vi.advanceTimersByTimeAsync(21_000); // 1 s, 4 s and 16 s between the reads
  await ix.queue.whenIdle();
  expect(ix.store!.files.get("old.md")).toMatchObject({ status: "failed", error: expect.stringContaining("EIO") as string });
  expect(cachedRead).toHaveBeenCalledTimes(4);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(cachedRead).toHaveBeenCalledTimes(5); // one probe, nothing queued
  expect(ix.queue.size).toBe(0);
  online = true;
  await vi.advanceTimersByTimeAsync(60_000);
  await ix.queue.whenIdle();
  expect(ix.store!.files.get("old.md")).toMatchObject({ status: "indexed" });
  expect(embedDocuments).toHaveBeenCalledTimes(1);
});

it("starts an unreachable embedding server again, at once when back online", async () => {
  const { s } = await setup();
  s.provider = "ollama";
  Object.assign(ix["deps"], { local: { get: () => ({ ollamaBaseUrl: "http://localhost" }) } });
  const request = vi.mocked(requestUrl);
  request.mockReset();
  request.mockRejectedValue(new Error("ECONNREFUSED"));
  fakeTimers();
  await ix.initProvider();
  expect(ix.status.kind).toBe("provider-error");
  await vi.advanceTimersByTimeAsync(30_000);
  expect(ix.status.kind).toBe("provider-error"); // tried again, still down
  request.mockResolvedValue(ok(1));
  ix.retryNow();
  await vi.waitFor(() => expect(ix.providerReady).toBe(true));
  expect(ix.status.kind).not.toBe("provider-error");
});
