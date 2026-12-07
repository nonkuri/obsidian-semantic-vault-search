// Index lifecycle: load/save, provider, change queue, start-up reconcile (SPEC §4, §8).

import { TFile, type App } from "obsidian";
import * as os from "os";
import * as path from "path";
import { promises as fs } from "fs";
import { FileSystemAdapter } from "obsidian";
import { t, type MessageKey } from "../i18n";
import {
  prefixesFor,
  InputTooLongError,
  isAbortError,
  ModelNotDownloadedError,
  ProviderUnavailableError,
  type EmbeddingProvider,
  type InitProgress,
} from "../embedding/EmbeddingProvider";
import { fitChunks, halveChunk } from "../embedding/inputLimit";
import { ModelStore, formatBytes } from "../embedding/modelStore";
import { OllamaProvider } from "../embedding/OllamaProvider";
import { OpenAICompatibleProvider } from "../embedding/OpenAICompatibleProvider";
import { TransformersProvider, type DownloadPlan } from "../embedding/TransformersProvider";
import { compileMatcher, type ScopeRules } from "../scope/ScopeRules";
import { search as searchStore, noteVector, type SearchHit, type SearchOptions } from "../search/SearchEngine";
import { activeModelId, type PluginSettings } from "../settings/settings";
import type { LocalSettingsStore } from "../settings/localSettings";
import { findIndexesForVaultName, IndexStorage, SAVED_DIR, savedIndexKey, type IndexManifest } from "../store/IndexStorage";
import { defaultIndexRoot, vaultKey } from "../store/paths";
import { CorruptIndexError, VectorStore } from "../store/VectorStore";
import { CHUNKER_VERSION, cpCount, chunkMarkdown, previewOf, type ChunkOutput } from "./Chunker";
import { compileEligibility } from "./filters";
import { sha256Hex } from "./hash";
import { IndexQueue, type Prepared, type QueueOp, type QueueProgress } from "./IndexQueue";
import { diff, type FileStat } from "./Reconciler";
import { RetryTimer } from "./RetryTimer";

export type IndexStatus =
  | { kind: "loading" }
  | { kind: "no-index" }
  | { kind: "needs-model"; bytes: number }
  | { kind: "downloading"; loaded: number; total: number }
  | { kind: "provider-error"; error: string }
  | { kind: "needs-rebuild"; reasons: MessageKey[] }
  | { kind: "ready" };

export interface ConfirmOptions {
  title: string;
  body: string | DocumentFragment;
  confirmText: string;
}

export interface IndexerDeps {
  app: App;
  getSettings(): PluginSettings;
  local: LocalSettingsStore;
  confirm(opts: ConfirmOptions): Promise<boolean>;
  confirmDownload(plan: DownloadPlan, dir: string): Promise<boolean>;
  notice(msg: string, timeoutMs?: number): void;
}

type Prep =
  | { kind: "noop" }
  | { kind: "remove" }
  | { kind: "touch"; mtime: number; size: number }
  | { kind: "skip"; mtime: number; size: number; reason: string }
  | { kind: "fail"; mtime: number; size: number; error: string }
  | { kind: "embed"; mtime: number; size: number; hash: string; chunks: ChunkOutput[] };

const SAVE_DEBOUNCE_MS = 5000;
const SAVE_EVERY_FILES = 200;
const READ_TIMEOUT_MS = 30_000;
const READ_RETRY_DELAYS = [1000, 4000, 16000];
const LOCK_REFRESH_MS = 2 * 60 * 1000;
/** Rough chunks/second used for time estimates before a real rate is measured. */
const ESTIMATED_RATE: Record<string, number> = { transformers: 4, ollama: 15, "openai-compatible": 30 };
/** Indexes kept for models that are not in use (SPEC §4.6). */
const MAX_SAVED_INDEXES = 3;
/** Fixed text whose embedding tells whether the model behind a name changed (SPEC §4.3). */
const PROBE_TEXT = "Semantic Vault Search model check. 埋め込みモデルの照合用テキスト。";
const PROBE_DIMS = 64;
const PROBE_MIN_COSINE = 0.98;
/** Unreadable notes tried before queuing them all again (SPEC §8.9). */
const READ_PROBES = 3;

function cosine(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na > 0 && nb > 0 ? dot / Math.sqrt(na * nb) : 0;
}

const keyOf = (m: { provider: string; modelId: string }) => savedIndexKey(m.provider, m.modelId);

interface Embedded {
  chunks: ChunkOutput[];
  vectors: Float32Array[];
}

/**
 * Embed chunks; when the server reports an input over the model's context (the character
 * estimate is only a guess for external APIs), find the chunk and halve it until it fits.
 */
async function embedSplittingOverlong(provider: EmbeddingProvider, chunks: ChunkOutput[]): Promise<Embedded> {
  if (chunks.length === 0) return { chunks, vectors: [] };
  const limit = provider.requestBatchSize;
  if (limit && chunks.length > limit) {
    const out: Embedded = { chunks: [], vectors: [] };
    for (let i = 0; i < chunks.length; i += limit) {
      const r = await embedSplittingOverlong(provider, chunks.slice(i, i + limit));
      out.chunks.push(...r.chunks);
      out.vectors.push(...r.vectors);
    }
    return out;
  }
  try {
    return { chunks, vectors: await provider.embedDocuments(chunks.map((c) => c.embedText)) };
  } catch (e) {
    if (!(e instanceof InputTooLongError)) throw e;
  }
  const mid = Math.ceil(chunks.length / 2);
  const parts = chunks.length > 1 ? [chunks.slice(0, mid), chunks.slice(mid)] : halveChunk(chunks[0]).map((c) => [c]);
  const out: Embedded = { chunks: [], vectors: [] };
  for (const part of parts) {
    const r = await embedSplittingOverlong(provider, part);
    out.chunks.push(...r.chunks);
    out.vectors.push(...r.vectors);
  }
  return out;
}

const sleep = (ms: number) => new Promise<void>((r) => window.setTimeout(r, ms));

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(Object.assign(new Error(`timed out after ${ms / 1000}s`), { code: "ETIMEDOUT" })), ms);
    p.then(
      (v) => {
        window.clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        window.clearTimeout(timer);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

export class Indexer {
  status: IndexStatus = { kind: "loading" };
  store: VectorStore | null = null;
  manifest: IndexManifest | null = null;
  provider: EmbeddingProvider | null = null;
  providerReady = false;
  readOnly = false;
  indexRoot = "";
  vaultKey = "";
  storage!: IndexStorage;
  modelStore!: ModelStore;
  queue: IndexQueue<Prep>;
  /** Increments whenever the vault's file/folder set changes (for count caches). */
  vaultVersion = 0;

  private listeners = new Set<() => void>();
  private saveTimer: number | null = null;
  private saving: Promise<void> = Promise.resolve();
  private commitsSinceSave = 0;
  private lockTimer: number | null = null;
  private eligible: (p: string) => boolean = () => false;
  private filterKey = "";
  private stopped = false;
  private ollamaNoticeShown = false;
  private embedStats = { chunks: 0, ms: 0 };
  private downloadAbort: AbortController | null = null;
  /** The index whose model check passed with this provider instance. */
  private verified: { provider: EmbeddingProvider; createdAt: string } | null = null;
  private switching: Promise<void> = Promise.resolve();
  /** Notes whose last read failed (e.g. Google Drive offline); retried automatically. */
  private unreadable = new Set<string>();
  private readProbeOffset = 0;
  /** SPEC §8.9: automatic retries. */
  private readonly retryQueue = new RetryTimer(() => this.retryBlockedQueue());
  private readonly retryReads = new RetryTimer(() => this.retryUnreadable());
  private readonly retryInit = new RetryTimer(() => this.retryProviderInit());

  constructor(private readonly deps: IndexerDeps) {
    this.queue = this.createQueue();
  }

  private createQueue(): IndexQueue<Prep> {
    const s = this.settings;
    const queue = new IndexQueue<Prep>(
      { prepare: (op) => this.prepare(op), commit: (op, p) => this.commit(op, p) },
      { debounceMs: s.debounceMs, readConcurrency: s.readConcurrency },
    );
    queue.onProgress(() => {
      this.scheduleRetries();
      this.emit();
    });
    return queue;
  }

  // ---- events -------------------------------------------------------------------------

  onChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  emit(): void {
    for (const l of this.listeners) {
      try {
        l();
      } catch (e) {
        console.error("[semantic-vault-search]", e);
      }
    }
  }

  private setStatus(s: IndexStatus): void {
    this.status = s;
    this.emit();
  }

  get app(): App {
    return this.deps.app;
  }

  get settings(): PluginSettings {
    return this.deps.getSettings();
  }

  /** The store is usable for searching. */
  get searchable(): boolean {
    return this.status.kind === "ready" && this.store !== null && this.providerReady;
  }

  /** Changes are applied to the store. */
  get active(): boolean {
    return this.store !== null && !this.readOnly && this.status.kind === "ready";
  }

  // ---- paths --------------------------------------------------------------------------

  vaultBasePath(): string {
    const a = this.app.vault.adapter;
    return a instanceof FileSystemAdapter ? a.getBasePath() : "";
  }

  resolvePaths(): void {
    const local = this.deps.local.get();
    this.indexRoot =
      local.indexRootOverride && local.indexRootOverride.trim() !== ""
        ? local.indexRootOverride
        : defaultIndexRoot({ platform: process.platform, env: process.env, homedir: os.homedir() });
    this.vaultKey = vaultKey(this.app.vault.getName(), this.vaultBasePath());
    this.storage = new IndexStorage(path.join(this.indexRoot, "vaults", this.vaultKey));
    this.modelStore = new ModelStore(path.join(this.indexRoot, "models"));
  }

  // ---- lifecycle ----------------------------------------------------------------------

  async start(): Promise<void> {
    this.stopped = false;
    this.setStatus({ kind: "loading" });
    this.resolvePaths();
    this.refreshFilters();
    try {
      await this.storage.ensureDir();
    } catch (e) {
      this.setStatus({ kind: "provider-error", error: `${this.indexRoot}: ${(e as Error).message}` });
      return;
    }
    this.readOnly = !(await this.storage.acquireLock());
    if (this.readOnly) this.deps.notice(t("notice.indexReadOnly"), 10000);
    else this.lockTimer = window.setInterval(() => void this.storage.refreshLock().catch(() => undefined), LOCK_REFRESH_MS);
    if (this.deps.local.get().indexingPaused) this.queue.pause();

    if (!this.readOnly) {
      // An interrupted save first, so the index it was writing is complete before anything looks at it.
      await this.storage.recoverSave().catch((e) => console.warn("[semantic-vault-search] could not finish an interrupted save", e));
      await this.storage.recoverSwap().catch((e) => console.warn("[semantic-vault-search] could not finish an interrupted index switch", e));
      await this.maybeAdoptPreviousIndex();
    }
    await this.loadIndex();
    await this.initProvider();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const r of [this.retryQueue, this.retryReads, this.retryInit]) r.reset();
    this.downloadAbort?.abort();
    this.queue.stop();
    if (this.lockTimer) window.clearInterval(this.lockTimer);
    this.lockTimer = null;
    if (this.saveTimer) {
      window.clearTimeout(this.saveTimer);
      this.saveTimer = null;
      await this.save();
    }
    await this.saving;
    await this.provider?.dispose().catch(() => undefined);
    this.provider = null;
    if (this.storage && !this.readOnly) await this.storage.releaseLock();
    this.listeners.clear();
  }

  /** Re-open everything (e.g. after the index location changed). */
  async restart(): Promise<void> {
    const listeners = [...this.listeners];
    await this.stop();
    for (const l of listeners) this.listeners.add(l);
    this.queue = this.createQueue();
    this.unreadable.clear();
    this.store = null;
    this.manifest = null;
    this.providerReady = false;
    await this.start();
  }

  /** The manifest of a new index built by the running provider with the current settings. */
  private manifestBase(dimensions: number): IndexManifest {
    const now = new Date().toISOString();
    return {
      formatVersion: 1,
      vaultName: this.app.vault.getName(),
      vaultBasePath: this.vaultBasePath(),
      provider: this.provider!.id,
      modelId: this.provider!.modelId,
      dimensions,
      chunkerVersion: CHUNKER_VERSION,
      chunkerParams: { ...this.settings.chunker },
      createdAt: now,
      updatedAt: now,
      slotCount: 0,
      liveCount: 0,
    };
  }

  /** Reasons why an existing manifest cannot be used with the current settings. */
  mismatchReasons(m: IndexManifest): MessageKey[] {
    const s = this.settings;
    const reasons: MessageKey[] = [];
    const running = this.providerReady ? this.provider : null;
    if (m.provider !== s.provider || (running && running.id !== m.provider)) reasons.push("reason.provider");
    else if (m.modelId !== activeModelId(s) || (running && running.modelId !== m.modelId)) reasons.push("reason.model");
    const p = m.chunkerParams;
    const c = s.chunker;
    if (
      m.chunkerVersion !== CHUNKER_VERSION ||
      p.maxChars !== c.maxChars ||
      p.overlapChars !== c.overlapChars ||
      (p.minChars ?? c.minChars) !== c.minChars ||
      p.includeFrontmatter !== c.includeFrontmatter ||
      p.includeTitle !== c.includeTitle
    )
      reasons.push("reason.chunker");
    if (this.providerReady && this.provider && this.provider.dimensions !== m.dimensions) reasons.push("reason.dimensions");
    return reasons;
  }

  private async loadIndex(): Promise<void> {
    this.store = null;
    this.manifest = null;
    try {
      const loaded = await this.storage.load();
      if (loaded) {
        this.manifest = loaded.manifest;
        this.store = loaded.store;
      }
    } catch (e) {
      if (e instanceof CorruptIndexError) {
        console.warn("[semantic-vault-search] corrupt index:", e.message);
        if (!this.readOnly) await this.storage.quarantine();
        this.deps.notice(t("notice.indexCorrupt"), 10000);
      } else {
        console.error("[semantic-vault-search] failed to load index", e);
      }
    }
  }

  /** SPEC §4.2: offer to take over an index created under a different vault path. */
  private async maybeAdoptPreviousIndex(): Promise<void> {
    if (await this.storage.hasIndex()) return;
    const others = await findIndexesForVaultName(path.join(this.indexRoot, "vaults"), this.app.vault.getName(), this.vaultKey);
    if (others.length === 0) return;
    const latest = others.sort((a, b) => b.manifest.updatedAt.localeCompare(a.manifest.updatedAt))[0];
    const ok = await this.deps.confirm({
      title: t("dialog.adopt.title"),
      body: t("dialog.adopt.body", { name: latest.manifest.vaultName, path: latest.manifest.vaultBasePath }),
      confirmText: t("dialog.adopt.confirm"),
    });
    if (!ok) return;
    const from = path.join(this.indexRoot, "vaults", latest.key);
    const source = new IndexStorage(from);
    for (const f of ["vectors.f32", "chunks.json", "files.json", "manifest.json"]) {
      await fs.copyFile(await source.source(f), this.storage.file(f));
    }
    // Indexes kept for other models come along; a half-finished switch there does not.
    await fs
      .cp(path.join(from, SAVED_DIR), this.storage.savedRoot(), { recursive: true, filter: (src) => !path.basename(src).startsWith(".") })
      .catch(() => undefined);
    this.deps.local.update({ adoptedFromKey: latest.key });
    // Keep the old directory: it may still be used if the old path comes back.
  }

  private createProvider(): EmbeddingProvider {
    const s = this.settings;
    const local = this.deps.local.get();
    switch (s.provider) {
      case "transformers":
        return new TransformersProvider(s.transformersModelId, this.modelStore);
      case "ollama":
        return new OllamaProvider(s.ollamaModelId, local.ollamaBaseUrl);
      case "openai-compatible":
        return new OpenAICompatibleProvider(s.openaiModelId, local.openaiBaseUrl, local.openaiApiKey);
    }
  }

  /** (Re)create the embedding provider and evaluate the index against it. */
  async initProvider(): Promise<void> {
    await this.provider?.dispose().catch(() => undefined);
    this.providerReady = false;
    this.provider = this.createProvider();
    const provider = this.provider;
    this.setStatus({ kind: "loading" });
    try {
      if (provider instanceof TransformersProvider) {
        const plan = await provider.downloadPlan();
        if (plan.files.length > 0) {
          this.setStatus({ kind: "needs-model", bytes: plan.totalBytes });
          return;
        }
      }
      await provider.init();
      if (this.provider !== provider || this.stopped) return;
      this.providerReady = true;
      this.retryInit.reset();
    } catch (e) {
      if (this.provider !== provider) return;
      if (e instanceof ModelNotDownloadedError) {
        this.setStatus({ kind: "needs-model", bytes: e.downloadBytes });
        return;
      }
      const msg = e instanceof Error ? e.message : String(e);
      console.warn("[semantic-vault-search] provider init failed:", msg);
      this.setStatus({ kind: "provider-error", error: msg });
      // A server that cannot be reached now may be back later (SPEC §8.9).
      if (!this.stopped && (provider instanceof OllamaProvider || provider instanceof OpenAICompatibleProvider)) this.retryInit.schedule();
      if (provider instanceof OllamaProvider && !this.ollamaNoticeShown) {
        this.ollamaNoticeShown = true;
        this.deps.notice(t("notice.ollamaMissing", { url: this.deps.local.get().ollamaBaseUrl, model: this.settings.ollamaModelId }), 15000);
      }
      return;
    }
    await this.evaluateIndex();
  }

  /** Decide the status once the provider is ready, then start incremental indexing. */
  async evaluateIndex(): Promise<void> {
    if (!this.readOnly && this.providerReady) await this.switchToSavedIndex();
    if (!this.manifest) {
      // A previous run may have been interrupted before the first save.
      this.store = null;
      this.setStatus({ kind: "no-index" });
      return;
    }
    const reasons = this.mismatchReasons(this.manifest);
    if (reasons.length > 0) {
      this.setStatus({ kind: "needs-rebuild", reasons });
      return;
    }
    if (!this.store) {
      await this.loadIndex();
      if (!this.store) {
        this.setStatus({ kind: "no-index" });
        return;
      }
    }
    if (!(await this.verifyModel())) {
      this.setStatus({ kind: "needs-rebuild", reasons: ["reason.modelChanged"] });
      return;
    }
    this.setStatus({ kind: "ready" });
    if (!this.readOnly) {
      const store = this.store;
      await this.reconcile();
      if (await this.storage.hasBackup()) {
        void this.finishIndex(store, "resume");
      }
    }
  }

  // ---- indexes kept for other models (SPEC §8.8) --------------------------------------

  /**
   * When the settings name a model other than the active index's and an index kept for that
   * model still matches the settings, put the active index aside and bring that one back.
   * The start-up scan then updates only the notes changed since it was last used.
   */
  private switchToSavedIndex(): Promise<void> {
    // One switch at a time: two evaluations in a row must not both move the same files.
    const run = this.switching.then(() => this.switchToSavedIndexNow());
    this.switching = run.catch(() => undefined);
    return run;
  }

  private async switchToSavedIndexNow(): Promise<void> {
    const provider = this.provider;
    if (!provider || provider.id !== this.settings.provider || provider.modelId !== activeModelId(this.settings)) return;
    const key = savedIndexKey(provider.id, provider.modelId);
    if (this.manifest ? keyOf(this.manifest) === key : await this.storage.hasIndex()) return; // never overwrite an index that did not load
    const saved = await this.storage.readSavedManifest(key);
    if (!saved || this.mismatchReasons(saved).length > 0) return;
    // Write pending changes of the index being put aside; queued work is found again by the scan.
    this.queue.clear();
    if (this.saveTimer) await this.save();
    await this.saving;
    try {
      if (this.manifest && (await this.storage.hasIndex())) await this.storage.stash(keyOf(this.manifest));
      await this.storage.restore(key);
    } catch (e) {
      console.error("[semantic-vault-search] failed to switch to a saved index", e);
      this.deps.notice(t("notice.savedIndexFailed", { error: (e as Error).message }), 10000);
      await this.storage.recoverSwap().catch(() => undefined);
    }
    this.unreadable.clear();
    await this.loadIndex();
    await this.storage.pruneSaved(MAX_SAVED_INDEXES).catch((e) => console.warn("[semantic-vault-search] could not prune saved indexes", e));
    if (this.manifest && keyOf(this.manifest) === key) this.deps.notice(t("notice.savedIndexRestored", { model: provider.modelId }), 10000);
  }

  private async computeProbe(provider: EmbeddingProvider): Promise<number[]> {
    const v = await provider.embedQuery(PROBE_TEXT);
    return Array.from(v.subarray(0, PROBE_DIMS), (x) => Math.round(x * 1e6) / 1e6);
  }

  /**
   * SPEC §4.3: compare the model's output for a fixed text with the one recorded when the
   * index was created, so a model replaced under the same name is noticed. An index from
   * before this check records it now. A provider error does not block the index.
   */
  private async verifyModel(): Promise<boolean> {
    const m = this.manifest;
    const provider = this.provider;
    if (!m || !provider || !this.providerReady) return true;
    if (this.verified?.provider === provider && this.verified.createdAt === m.createdAt) return true;
    let probe: number[];
    try {
      probe = await this.computeProbe(provider);
    } catch (e) {
      console.warn("[semantic-vault-search] model check failed:", e);
      return true;
    }
    if (this.manifest !== m || this.provider !== provider) return true;
    if (m.probe) {
      if (cosine(m.probe, probe) < PROBE_MIN_COSINE) return false;
    } else if (!this.readOnly) {
      m.probe = probe;
      this.scheduleSave();
    }
    this.verified = { provider, createdAt: m.createdAt };
    return true;
  }

  savedIndexes() {
    return this.storage.listSaved();
  }

  async deleteSavedIndex(key: string, modelId: string): Promise<boolean> {
    if (this.readOnly) return false;
    const ok = await this.deps.confirm({
      title: t("dialog.deleteSaved.title"),
      body: t("dialog.deleteSaved.body", { model: modelId }),
      confirmText: t("dialog.deleteSaved.confirm"),
    });
    if (!ok) return false;
    await this.storage.deleteSaved(key);
    return true;
  }

  // ---- model download -----------------------------------------------------------------

  async downloadModel(): Promise<void> {
    const provider = this.provider;
    if (!(provider instanceof TransformersProvider)) return;
    let plan: DownloadPlan;
    try {
      plan = await provider.downloadPlan();
    } catch (e) {
      this.deps.notice(t("notice.downloadFailed", { error: (e as Error).message }));
      return;
    }
    if (plan.files.length > 0) {
      const ok = await this.deps.confirmDownload(plan, this.modelStore.modelsDir);
      if (!ok) return;
      this.downloadAbort = new AbortController();
      this.setStatus({ kind: "downloading", loaded: 0, total: plan.totalBytes });
      try {
        await provider.download(
          plan,
          (p: InitProgress) => this.setStatus({ kind: "downloading", loaded: p.loaded, total: p.total }),
          this.downloadAbort.signal,
        );
      } catch (e) {
        if (!isAbortError(e)) this.deps.notice(t("notice.downloadFailed", { error: (e as Error).message }), 10000);
        this.setStatus({ kind: "needs-model", bytes: plan.totalBytes });
        return;
      } finally {
        this.downloadAbort = null;
      }
    }
    await this.initProvider();
  }

  // ---- file eligibility ---------------------------------------------------------------

  refreshFilters(): void {
    const s = this.settings;
    const key = JSON.stringify([s.excludePatterns, s.excludeDriveConflictCopies]);
    if (key === this.filterKey) return;
    this.filterKey = key;
    this.eligible = compileEligibility(
      { excludePatterns: s.excludePatterns, excludeDriveConflictCopies: s.excludeDriveConflictCopies },
      (p) => this.app.vault.getAbstractFileByPath(p) instanceof TFile,
    );
  }

  isEligible(p: string): boolean {
    return this.eligible(p);
  }

  /** Eligible and inside the index scope. */
  isTarget(p: string, scope: ScopeRules = this.settings.indexScope): boolean {
    return this.eligible(p) && compileMatcher(scope)(p);
  }

  eligibleFiles(): TFile[] {
    return this.app.vault.getMarkdownFiles().filter((f) => this.eligible(f.path));
  }

  targetFiles(scope: ScopeRules = this.settings.indexScope): TFile[] {
    const m = compileMatcher(scope);
    return this.eligibleFiles().filter((f) => m(f.path));
  }

  estimateMinutes(noteCount: number): number {
    const rate = this.embedStats.ms > 0 ? (this.embedStats.chunks / this.embedStats.ms) * 1000 : ESTIMATED_RATE[this.settings.provider] ?? 5;
    const avgChunks = this.store && this.store.files.size > 0 ? this.store.liveCount / this.store.files.size : 2;
    return Math.max(1, Math.ceil((noteCount * avgChunks) / rate / 60));
  }

  // ---- reconcile / create / rebuild ---------------------------------------------------

  /** SPEC §8.5. Removals are applied at once; upserts go to the queue (newest first). */
  async reconcile(): Promise<number> {
    const store = this.store;
    if (!store || this.readOnly) return 0;
    this.refreshFilters();
    const current: FileStat[] = this.eligibleFiles().map((f) => ({ path: f.path, mtime: f.stat.mtime, size: f.stat.size }));
    const inScope = compileMatcher(this.settings.indexScope);
    const ops = diff(current, [...store.files.values()], inScope, this.settings.maxFileSizeKB * 1024);
    let upserts = 0;
    const queued: QueueOp[] = [];
    let i = 0;
    for (const op of ops) {
      if (op.type === "remove") store.removeFile(op.path);
      else {
        queued.push({ kind: "upsert", path: op.path });
        upserts++;
      }
      if (++i % 1000 === 0) await sleep(0); // yield to the UI
    }
    if (ops.some((o) => o.type === "remove")) this.scheduleSave();
    this.queue.pushMany(queued);
    this.emit();
    return upserts;
  }

  async createIndex(): Promise<void> {
    if (!this.providerReady || !this.provider || this.readOnly) return;
    if (!(await this.syncProvider())) return;
    const count = this.targetFiles().length;
    const ok = await this.deps.confirm({
      title: t("dialog.create.title"),
      body: t("dialog.create.body", { count, minutes: this.estimateMinutes(count) }),
      confirmText: t("dialog.create.confirm"),
    });
    if (!ok) return;
    await this.startFresh(false);
  }

  /** SPEC §8.7: back up, rebuild from scratch, drop the backup when done. */
  async rebuild(): Promise<void> {
    if (this.readOnly) return;
    if (!this.providerReady) {
      if (this.status.kind === "needs-model") await this.downloadModel();
      if (!this.providerReady) return;
    }
    if (!(await this.syncProvider())) return;
    const count = this.targetFiles().length;
    const ok = await this.deps.confirm({
      title: t("dialog.rebuild.title"),
      body: t("dialog.rebuild.body", { count }),
      confirmText: t("dialog.rebuild.confirm"),
    });
    if (!ok) return;
    await this.startFresh(true);
  }

  /** Make sure the running provider is the one the settings name, so a new index matches them. */
  private async syncProvider(): Promise<boolean> {
    const p = this.provider;
    if (p && this.providerReady && p.id === this.settings.provider && p.modelId === activeModelId(this.settings)) return true;
    await this.initProvider();
    return this.providerReady;
  }

  /**
   * Replace the index with an empty one and index every target file. Nothing is touched on
   * disk until the new manifest is known to match the settings; if writing fails, the
   * previous index (still in memory) is written back.
   */
  private async startFresh(backup: boolean): Promise<void> {
    const provider = this.provider as EmbeddingProvider;
    const base = this.manifestBase(provider.dimensions);
    const reasons = this.mismatchReasons(base);
    if (reasons.length) {
      // Settings changed while the confirmation was open: start over from the new settings.
      this.deps.notice(t("notice.indexMismatch", { reason: reasons.map((r) => t(r)).join(", ") }), 10000);
      await this.evaluateIndex();
      return;
    }
    this.setStatus({ kind: "loading" });
    this.queue.clear();
    if (this.saveTimer) window.clearTimeout(this.saveTimer);
    this.saveTimer = null;
    await this.saving;
    const probe = await this.computeProbe(provider).catch(() => undefined);
    if (probe) base.probe = probe;
    const store = new VectorStore(provider.dimensions);
    const old = this.manifest;
    try {
      // SPEC §8.7/§8.8: an index of another model is kept for later; one of this model is replaced.
      if (old && keyOf(old) !== keyOf(base) && (await this.storage.hasIndex())) {
        await this.storage.stash(keyOf(old));
        await this.storage.pruneSaved(MAX_SAVED_INDEXES).catch((e) => console.warn("[semantic-vault-search] could not prune saved indexes", e));
      } else if (backup) await this.storage.backup();
      await this.storage.deleteSaved(keyOf(base));
      this.manifest = await this.storage.save(base, store);
      this.store = store;
      this.unreadable.clear();
      if (probe) this.verified = { provider, createdAt: base.createdAt };
    } catch (e) {
      await this.recoverFailedStart(e);
      return;
    }
    this.setStatus({ kind: "ready" });
    await this.reconcile();
    void this.finishIndex(store, backup ? "rebuild" : "create");
  }

  private async finishIndex(store: VectorStore, mode: "create" | "rebuild" | "resume"): Promise<void> {
    const current = () => this.store === store && this.active && !this.stopped && !this.readOnly;
    await this.queue.whenIdle();
    if (!current()) return;
    const saved = this.save();
    // Serialize cleanup with saves so another rebuild cannot replace the backup mid-deletion.
    this.saving = saved.then(async (ok) => {
      if (!current()) return;
      if (!ok) {
        this.deps.notice(t("notice.indexSaveFailed"), 10000);
        return;
      }
      if (mode !== "create") await this.storage.deleteBackup().catch((e) => console.warn("[semantic-vault-search] backup cleanup failed", e));
      if (mode !== "resume" && current()) this.deps.notice(t("notice.indexDone", { count: store.files.size }));
    });
    await this.saving;
  }

  private async recoverFailedStart(e: unknown): Promise<void> {
    const message = e instanceof Error ? e.message : String(e);
    console.error("[semantic-vault-search] failed to start a new index", e);
    this.deps.notice(t("notice.rebuildFailed", { error: message }), 10000);
    if (this.store && this.manifest) {
      // The previous index is intact in memory: write it over whatever the backup moved away.
      try {
        this.manifest = await this.storage.save(this.manifest, this.store);
        // Drop the copy put aside (whole or half-made): this index is the active one again.
        await this.storage.recoverSwap().catch(() => undefined);
        await this.storage.deleteSaved(keyOf(this.manifest)).catch(() => undefined);
      } catch (e2) {
        console.error("[semantic-vault-search] failed to restore the index", e2);
        this.setStatus({ kind: "provider-error", error: (e2 as Error).message });
        return;
      }
    }
    await this.evaluateIndex();
  }

  retryFailed(): void {
    if (!this.store || !this.active) return;
    const ops: QueueOp[] = [...this.store.files.values()].filter((r) => r.status === "failed").map((r) => ({ kind: "upsert", path: r.path }));
    this.queue.pushMany(ops);
  }

  setPaused(paused: boolean): void {
    this.deps.local.update({ indexingPaused: paused });
    if (paused) this.queue.pause();
    else this.queue.resume();
    this.emit();
  }

  // ---- automatic retries (SPEC §8.9) --------------------------------------------------

  /** Called on every queue change: wait and retry what is stuck, unless the user paused. */
  private scheduleRetries(): void {
    if (this.stopped || !this.active || this.queue.paused) return;
    if (this.queue.blocked) this.retryQueue.schedule();
    else if (this.queue.size === 0 && this.unreadable.size > 0) this.retryReads.schedule();
  }

  /** Try waiting retries now, e.g. when the computer is back online. */
  retryNow(): void {
    for (const r of [this.retryQueue, this.retryReads, this.retryInit]) r.now();
  }

  /** The queue stopped because the provider failed: resume once it answers again. */
  private async retryBlockedQueue(): Promise<boolean> {
    if (this.stopped || !this.queue.blocked || this.queue.paused) return true;
    const provider = this.provider;
    if (!provider || !this.providerReady) return false;
    try {
      await provider.embedQuery("health check");
    } catch {
      return false;
    }
    if (this.provider === provider && this.queue.blocked && !this.queue.paused && !this.stopped) this.queue.resume();
    return true;
  }

  /**
   * Queue the notes that could not be read once a few of them can be read again. While they
   * cannot (Google Drive offline), a full pass would only fail again, slowly.
   */
  private async retryUnreadable(): Promise<boolean> {
    const store = this.store;
    if (this.stopped || !store || !this.active || this.queue.paused) return true;
    const paths = [...this.unreadable].filter((p) => store.files.get(p)?.status === "failed");
    this.unreadable = new Set(paths);
    if (paths.length === 0) return true;
    const start = this.readProbeOffset++;
    let readable = false;
    for (let i = 0; i < Math.min(READ_PROBES, paths.length) && !readable; i++) {
      const file = this.app.vault.getAbstractFileByPath(paths[(start + i) % paths.length]);
      if (!(file instanceof TFile)) readable = true; // gone: the queue drops it from the index
      else readable = await withTimeout(this.app.vault.cachedRead(file), READ_TIMEOUT_MS).then(() => true, () => false);
    }
    if (!readable) return false;
    if (store === this.store && this.active && !this.stopped) this.queue.pushMany(paths.map((p) => ({ kind: "upsert", path: p })));
    return true;
  }

  /** The provider could not start (e.g. the server was unreachable): start it again. */
  private async retryProviderInit(): Promise<boolean> {
    if (this.stopped || this.providerReady || this.status.kind !== "provider-error") return true;
    await this.initProvider();
    return this.providerReady || this.status.kind !== "provider-error";
  }

  // ---- scope / settings changes -------------------------------------------------------

  /** SPEC §8.6: files that left the scope are removed now; returns paths that joined it. */
  applyIndexScopeRemovals(): void {
    const store = this.store;
    if (!store || !this.active) return;
    let changed = false;
    for (const p of [...store.files.keys()]) {
      if (!this.isTarget(p)) {
        store.removeFile(p);
        changed = true;
      }
    }
    if (changed) {
      this.scheduleSave();
      this.emit();
    }
  }

  /** Files in scope that are not in the index yet. */
  pendingAdditions(): string[] {
    const store = this.store;
    if (!store) return [];
    return this.targetFiles()
      .filter((f) => !store.files.has(f.path))
      .map((f) => f.path);
  }

  /** Ask and enqueue the notes that joined the scope. */
  async confirmAndAddPending(): Promise<void> {
    if (!this.active) return;
    const add = this.pendingAdditions();
    if (add.length === 0) return;
    const ok = await this.deps.confirm({
      title: t("dialog.addScope.title"),
      body: t("dialog.addScope.body", { count: add.length, minutes: this.estimateMinutes(add.length) }),
      confirmText: t("dialog.addScope.confirm"),
    });
    if (ok) await this.reconcile();
  }

  updateQueueOptions(): void {
    this.queue.opts = { debounceMs: this.settings.debounceMs, readConcurrency: this.settings.readConcurrency };
  }

  // ---- queue handlers -----------------------------------------------------------------

  private async readWithRetry(file: TFile): Promise<string> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await withTimeout(this.app.vault.cachedRead(file), READ_TIMEOUT_MS);
      } catch (e) {
        if (attempt >= READ_RETRY_DELAYS.length || this.stopped) throw e;
        await sleep(READ_RETRY_DELAYS[attempt]);
      }
    }
  }

  private async prepareUpsert(p: string): Promise<Prep> {
    const file = this.app.vault.getAbstractFileByPath(p);
    if (!(file instanceof TFile)) return { kind: "remove" };
    if (!this.isTarget(p)) return { kind: "remove" };
    const rec = this.store?.files.get(p);
    const { mtime, size } = file.stat;
    const oversized = size > this.settings.maxFileSizeKB * 1024;
    if (rec && oversized === (rec.status === "skipped") && rec.mtime === mtime && rec.size === size && rec.status !== "failed") return { kind: "noop" };
    if (oversized) return { kind: "skip", mtime, size, reason: `larger than ${this.settings.maxFileSizeKB} KB` };
    let content: string;
    try {
      content = await this.readWithRetry(file);
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      return { kind: "fail", mtime, size, error: [err.code, err.message].filter(Boolean).join(": ") };
    }
    const hash = sha256Hex(content);
    if (rec && rec.hash === hash && rec.status === "indexed") return { kind: "touch", mtime, size };
    const chunks = chunkMarkdown({ path: p, content, title: file.basename }, this.manifest!.chunkerParams);
    return { kind: "embed", mtime, size, hash, chunks };
  }

  private async prepare(op: QueueOp): Promise<Prep> {
    if (op.kind === "upsert") return this.prepareUpsert(op.path);
    return { kind: "noop" };
  }

  private async commit(op: QueueOp, prepared: Prepared<Prep>): Promise<void> {
    const store = this.store;
    if (!store || !this.active || this.stopped) return;
    switch (op.kind) {
      case "remove":
        if (store.removeFile(op.path)) this.afterCommit();
        return;
      case "rename": {
        const newIn = this.isTarget(op.path);
        const retitle = this.manifest!.chunkerParams.includeTitle &&
          op.oldPath.split("/").pop() !== op.path.split("/").pop();
        if (store.files.has(op.oldPath)) {
          if (newIn) {
            store.renameFile(op.oldPath, op.path);
            // Persist invalidation even if the provider fails or the queue is interrupted.
            if (retitle) store.putFileRecord({ ...store.files.get(op.path)!, status: "failed", hash: "", error: "renamed; waiting to re-embed with the new title" });
          } else store.removeFile(op.oldPath);
          this.afterCommit();
        }
        if (newIn && (retitle || op.thenUpsert || !store.files.has(op.path))) {
          const value = await this.prepareUpsert(op.path);
          if (store === this.store && this.active) await this.commitUpsert(op.path, { ok: true, value });
        }
        return;
      }
      case "upsert":
        await this.commitUpsert(op.path, prepared);
        return;
    }
  }

  private async commitUpsert(p: string, prepared: Prepared<Prep>): Promise<void> {
    const store = this.store;
    if (!store) return;
    this.unreadable.delete(p);
    if (!prepared.ok) {
      const error = prepared.error instanceof Error ? prepared.error.message : String(prepared.error);
      store.putFileRecord({ path: p, mtime: 0, size: 0, hash: "", chunkIds: store.files.get(p)?.chunkIds ?? [], status: "failed", error, indexedAt: Date.now() });
      this.afterCommit();
      return;
    }
    const prep = prepared.value;
    // The size policy can change while this operation is waiting in the queue.
    if ("size" in prep && (prep.size > this.settings.maxFileSizeKB * 1024) !== (prep.kind === "skip")) {
      this.queue.pushMany([{ kind: "upsert", path: p }]);
      return;
    }
    const now = Date.now();
    switch (prep.kind) {
      case "noop":
        return;
      case "remove":
        if (store.removeFile(p)) this.afterCommit();
        return;
      case "touch": {
        const rec = store.files.get(p);
        if (rec) store.putFileRecord({ ...rec, mtime: prep.mtime, size: prep.size });
        this.afterCommit();
        return;
      }
      case "skip":
        store.setFile({ path: p, mtime: prep.mtime, size: prep.size, hash: "", status: "skipped", error: prep.reason, indexedAt: now }, [], []);
        this.afterCommit();
        return;
      case "fail": {
        // Keep previous chunks searchable; retry automatically and on the next scan.
        this.unreadable.add(p);
        const rec = store.files.get(p);
        store.putFileRecord({ path: p, mtime: prep.mtime, size: prep.size, hash: rec?.hash ?? "", chunkIds: rec?.chunkIds ?? [], status: "failed", error: prep.error, indexedAt: now });
        this.afterCommit();
        return;
      }
      case "embed": {
        const provider = this.provider;
        const result = await this.embedWithHealthCheck(p, prep.chunks);
        // The model may have been switched meanwhile: its vectors do not belong in this store.
        if (this.store !== store || this.provider !== provider) return;
        if (prep.size > this.settings.maxFileSizeKB * 1024) {
          this.queue.pushMany([{ kind: "upsert", path: p }]);
          return;
        }
        if ("error" in result) {
          const rec = store.files.get(p);
          store.putFileRecord({ path: p, mtime: prep.mtime, size: prep.size, hash: "", chunkIds: rec?.chunkIds ?? [], status: "failed", error: result.error, indexedAt: now });
          this.afterCommit();
          return;
        }
        store.setFile(
          { path: p, mtime: prep.mtime, size: prep.size, hash: prep.hash, status: "indexed", indexedAt: now },
          result.chunks.map((c) => ({ path: p, headingPath: c.headingPath, startLine: c.startLine, endLine: c.endLine, preview: previewOf(c.text || c.embedText) })),
          result.vectors,
        );
        this.afterCommit();
        return;
      }
    }
  }

  /**
   * Embed a file's chunks. If it fails, check whether the provider itself works: if it does,
   * the file is marked failed; if not, throw so the queue blocks until resumed.
   */
  private async embedWithHealthCheck(p: string, raw: ChunkOutput[]): Promise<Embedded | { error: string }> {
    const provider = this.provider;
    if (!provider || !this.providerReady) throw new ProviderUnavailableError("provider not ready");
    const t0 = performance.now();
    try {
      const prefix = prefixesFor(provider.modelId).passage;
      const chunks = provider.fitDocuments ? await provider.fitDocuments(raw)
        : fitChunks(raw, (text) => cpCount(prefix + text) <= provider.maxInputChars);
      const result = await embedSplittingOverlong(provider, chunks);
      this.embedStats.chunks += result.chunks.length;
      this.embedStats.ms += performance.now() - t0;
      return result;
    } catch (e) {
      console.warn(`[semantic-vault-search] embedding failed for ${p}:`, e);
      try {
        await provider.embedQuery("health check");
      } catch {
        throw e; // provider down: the queue blocks until resumed
      }
      return { error: (e as Error).message };
    }
  }

  private afterCommit(): void {
    this.commitsSinceSave++;
    if (this.commitsSinceSave >= SAVE_EVERY_FILES) void this.save();
    else this.scheduleSave();
  }

  // ---- persistence --------------------------------------------------------------------

  scheduleSave(): void {
    if (this.readOnly || this.stopped) return;
    if (this.saveTimer) window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => {
      this.saveTimer = null;
      void this.save();
    }, SAVE_DEBOUNCE_MS);
  }

  save(): Promise<boolean> {
    if (this.readOnly || !this.store || !this.manifest) return this.saving.then(() => false);
    const store = this.store;
    this.commitsSinceSave = 0;
    if (this.saveTimer) {
      window.clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    // Settings may have changed since this store was built.
    const base = { ...this.manifest, vaultName: this.app.vault.getName(), vaultBasePath: this.vaultBasePath() };
    const saved = this.saving
      .then(() => this.storage.save(base, store))
      .then((m) => {
        if (this.store === store) this.manifest = m;
        return true;
      })
      .catch((e) => {
        console.error("[semantic-vault-search] failed to save index", e);
        return false;
      });
    this.saving = saved.then(() => undefined);
    return saved;
  }

  // ---- vault events (called by VaultWatcher) ------------------------------------------

  onFileChanged(p: string): void {
    if (!this.active || !p.toLowerCase().endsWith(".md")) return;
    if (this.isTarget(p) || this.store?.files.has(p)) this.queue.push({ kind: "upsert", path: p });
  }

  onFileDeleted(p: string): void {
    if (!this.active) return;
    if (this.store?.files.has(p)) this.queue.push({ kind: "remove", path: p });
  }

  onFileRenamed(oldPath: string, newPath: string): void {
    if (!this.active) return;
    const known = this.store?.files.has(oldPath);
    if (!known && !newPath.toLowerCase().endsWith(".md")) return;
    this.queue.push({ kind: "rename", oldPath, path: newPath });
  }

  onFolderRenamed(oldPath: string, newPath: string): void {
    if (!this.store || !this.active) return;
    for (const p of [...this.store.files.keys()]) {
      if (p.startsWith(oldPath + "/")) this.onFileRenamed(p, newPath + p.slice(oldPath.length));
    }
  }

  onFolderDeleted(folder: string): void {
    if (!this.store || !this.active) return;
    for (const p of [...this.store.files.keys()]) if (p.startsWith(folder + "/")) this.onFileDeleted(p);
  }

  // ---- search -------------------------------------------------------------------------

  async embedQuery(text: string, signal?: AbortSignal): Promise<Float32Array | null> {
    if (!this.provider || !this.providerReady) return null;
    return this.provider.embedQuery(text, signal);
  }

  search(vector: Float32Array, opts: Partial<SearchOptions> & { scope: ScopeRules }): SearchHit[] {
    if (!this.store) return [];
    const s = this.settings;
    return searchStore(this.store, vector, {
      topK: s.topK,
      minScore: s.minScore,
      groupByNote: true,
      maxChunksPerNote: s.maxChunksPerNote,
      ...opts,
    });
  }

  noteVector(p: string): Float32Array | null {
    return this.store ? noteVector(this.store, p) : null;
  }

  // ---- reporting ----------------------------------------------------------------------

  queueProgress(): QueueProgress {
    return this.queue.progress();
  }

  failedFiles(): { path: string; error?: string }[] {
    if (!this.store) return [];
    return [...this.store.files.values()].filter((r) => r.status === "failed").map((r) => ({ path: r.path, error: r.error }));
  }

  indexedNoteCount(): number {
    if (!this.store) return 0;
    let n = 0;
    for (const r of this.store.files.values()) if (r.status === "indexed") n++;
    return n;
  }

  describeStatus(): string {
    switch (this.status.kind) {
      case "needs-model":
        return t("view.state.needsModel", { size: formatBytes(this.status.bytes) });
      default:
        return this.status.kind;
    }
  }
}
