// Settings screen (SPEC §9.6), built with Obsidian's declarative settings API (1.13.0+) so the
// settings appear in Obsidian's settings search.

import { Notice, PluginSettingTab, type Setting, type SettingDefinition, type SettingDefinitionItem } from "obsidian";
import * as path from "path";
import { setLanguage, t, type MessageKey } from "../i18n";
import { obsidianUiLanguage } from "../i18n/uiLanguage";
import { formatBytes, PRESET_MODEL_IDS } from "../embedding/modelStore";
import { OllamaProvider } from "../embedding/OllamaProvider";
import { OpenAICompatibleProvider } from "../embedding/OpenAICompatibleProvider";
import { TransformersProvider } from "../embedding/TransformersProvider";
import { CHUNKER_VERSION } from "../indexing/Chunker";
import { FolderTreeSelector } from "../scope/FolderTreeSelector";
import { rulesEqual } from "../scope/ScopeRules";
import { validateIndexRoot } from "../store/paths";
import type SemanticVaultSearchPlugin from "../main";
import { chunkLimits, clampChunkSizes, type PluginSettings, type ProviderId } from "./settings";

interface Snapshot {
  provider: string;
  filters: string;
  indexScope: PluginSettings["indexScope"];
  maxFileSizeKB: number;
}

/** How a control key reads and writes its value. */
interface Binding {
  get(): unknown;
  set(value: unknown): void;
}

type ChunkSizeKey = "maxChars" | "overlapChars" | "minChars";

const CUSTOM_MODEL = "__custom";
const DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434";
const DEFAULT_OPENAI_URL = "https://api.openai.com/v1";

export class SettingTab extends PluginSettingTab {
  /** The settings as last applied to the indexer; changes are applied when the tab closes. */
  private applied: Snapshot;
  private readonly bindings: Map<string, Binding>;
  /** The chunk size inputs currently rendered (their limits depend on each other). */
  private readonly chunkInputs = new Map<ChunkSizeKey, HTMLInputElement>();
  private rebuildNote: Setting | null = null;

  constructor(private readonly plugin: SemanticVaultSearchPlugin) {
    super(plugin.app, plugin);
    this.icon = "search";
    this.bindings = this.createBindings();
    this.applied = this.snap();
  }

  private get s(): PluginSettings {
    return this.plugin.settings;
  }

  private snap(): Snapshot {
    const s = this.s;
    const l = this.plugin.local.get();
    return {
      provider: JSON.stringify([s.provider, s.transformersModelId, s.ollamaModelId, s.openaiModelId, l.ollamaBaseUrl, l.openaiBaseUrl, l.openaiApiKey ?? ""]),
      filters: JSON.stringify([s.excludePatterns, s.excludeDriveConflictCopies]),
      indexScope: { rules: { ...s.indexScope.rules } },
      maxFileSizeKB: s.maxFileSizeKB,
    };
  }

  // ---- control values ---------------------------------------------------------------

  getControlValue(key: string): unknown {
    return this.bindings.get(key)?.get();
  }

  setControlValue(key: string, value: unknown): void {
    this.bindings.get(key)?.set(value);
  }

  private createBindings(): Map<string, Binding> {
    const save = () => this.plugin.saveSettings();
    const local = this.plugin.local;
    const str = (v: unknown) => (typeof v === "string" ? v : "");
    const assign = (key: keyof PluginSettings, v: unknown) => ((this.s as unknown as Record<string, unknown>)[key] = v);
    const plain = (key: keyof PluginSettings, after?: () => void): Binding => ({
      get: () => this.s[key],
      set: (v) => {
        assign(key, v);
        save();
        after?.();
      },
    });
    const int = (key: keyof PluginSettings, after?: () => void): Binding => ({
      get: () => this.s[key],
      set: (v) => {
        assign(key, Math.round(Number(v)));
        save();
        after?.();
      },
    });
    const trimmed = (key: "ollamaModelId" | "openaiModelId", fallback: string): Binding => ({
      get: () => this.s[key],
      set: (v) => {
        this.s[key] = str(v).trim() || fallback;
        save();
      },
    });
    const chunkerFlag = (key: "includeFrontmatter" | "includeTitle"): Binding => ({
      get: () => this.s.chunker[key],
      set: (v) => {
        this.s.chunker[key] = v === true;
        save();
        this.updateRebuildNote();
      },
    });
    const updateQueue = () => this.plugin.indexer.updateQueueOptions();
    return new Map<string, Binding>([
      [
        "provider",
        {
          get: () => this.s.provider,
          set: (v) => {
            this.s.provider = str(v) as ProviderId;
            save();
            this.update(); // provider-specific rows are only rendered for the selected provider
          },
        },
      ],
      [
        "transformersModelChoice",
        {
          get: () => (PRESET_MODEL_IDS.includes(this.s.transformersModelId) ? this.s.transformersModelId : CUSTOM_MODEL),
          set: (v) => {
            const choice = str(v);
            if (choice !== CUSTOM_MODEL) this.s.transformersModelId = choice;
            else if (PRESET_MODEL_IDS.includes(this.s.transformersModelId)) this.s.transformersModelId = "";
            save();
            this.update(); // the model status row depends on the model
          },
        },
      ],
      [
        "transformersModelId",
        {
          get: () => this.s.transformersModelId,
          set: (v) => {
            this.s.transformersModelId = str(v).trim();
            save();
          },
        },
      ],
      ["ollamaBaseUrl", { get: () => local.get().ollamaBaseUrl, set: (v) => local.update({ ollamaBaseUrl: str(v).trim() || DEFAULT_OLLAMA_URL }) }],
      ["ollamaModelId", trimmed("ollamaModelId", "bge-m3")],
      ["openaiBaseUrl", { get: () => local.get().openaiBaseUrl, set: (v) => local.update({ openaiBaseUrl: str(v).trim() || DEFAULT_OPENAI_URL }) }],
      ["openaiModelId", trimmed("openaiModelId", "text-embedding-3-small")],
      [
        "excludePatterns",
        {
          get: () => this.s.excludePatterns.join("\n"),
          set: (v) => {
            this.s.excludePatterns = str(v)
              .split("\n")
              .map((x) => x.trim())
              .filter(Boolean);
            save();
          },
        },
      ],
      ["excludeDriveConflictCopies", plain("excludeDriveConflictCopies")],
      ["maxFileSizeKB", int("maxFileSizeKB")],
      ["includeFrontmatter", chunkerFlag("includeFrontmatter")],
      ["includeTitle", chunkerFlag("includeTitle")],
      ["topK", int("topK")],
      ["maxChunksPerNote", int("maxChunksPerNote")],
      ["minScore", plain("minScore")],
      ["searchAsYouType", plain("searchAsYouType")],
      ["searchDebounceMs", int("searchDebounceMs")],
      ["showScores", plain("showScores", () => this.plugin.refreshViews())],
      [
        "language",
        {
          get: () => this.s.language,
          set: (v) => {
            this.s.language = str(v) as PluginSettings["language"];
            setLanguage(this.s.language, obsidianUiLanguage());
            save();
            this.plugin.refreshViews();
            this.update(); // re-create the definitions in the new language
          },
        },
      ],
      ["readConcurrency", int("readConcurrency", updateQueue)],
      ["debounceMs", int("debounceMs", updateQueue)],
    ]);
  }

  // ---- definitions --------------------------------------------------------------------

  getSettingDefinitions(): SettingDefinitionItem[] {
    const provider = () => this.s.provider;
    return [
      {
        type: "group",
        heading: t("settings.section.provider"),
        items: [
          {
            name: t("settings.provider"),
            desc: t("settings.provider.desc"),
            control: {
              type: "dropdown",
              key: "provider",
              options: {
                transformers: t("settings.provider.transformers"),
                ollama: t("settings.provider.ollama"),
                "openai-compatible": t("settings.provider.openai"),
              },
            },
          },
          ...this.transformersDefinitions(() => provider() === "transformers"),
          ...this.ollamaDefinitions(() => provider() === "ollama"),
          ...this.openaiDefinitions(() => provider() === "openai-compatible"),
        ],
      },
      {
        type: "group",
        heading: t("settings.section.scope"),
        items: [
          {
            name: t("settings.section.scope"),
            desc: t("settings.scope.desc"),
            render: (setting) => this.renderScopeTree(setting),
          },
        ],
      },
      {
        type: "group",
        heading: t("settings.section.files"),
        items: [
          {
            name: t("settings.excludePatterns"),
            desc: t("settings.excludePatterns.desc"),
            control: { type: "textarea", key: "excludePatterns", rows: 4 },
          },
          {
            name: t("settings.excludeConflicts"),
            desc: t("settings.excludeConflicts.desc"),
            control: { type: "toggle", key: "excludeDriveConflictCopies" },
          },
          this.integerDefinition("maxFileSizeKB", t("settings.maxFileSize"), 1, 100000),
        ],
      },
      {
        type: "group",
        heading: t("settings.section.chunking"),
        items: [
          {
            name: t("settings.chunking.rebuild"),
            searchable: false,
            render: (setting) => {
              setting.setName("");
              this.rebuildNote = setting;
              this.updateRebuildNote();
              return () => {
                if (this.rebuildNote === setting) this.rebuildNote = null;
              };
            },
          },
          ...(["maxChars", "overlapChars", "minChars"] as const).map((key) => this.chunkSizeDefinition(key)),
          { name: t("settings.includeFrontmatter"), control: { type: "toggle", key: "includeFrontmatter" } },
          { name: t("settings.includeTitle"), control: { type: "toggle", key: "includeTitle" } },
        ],
      },
      {
        type: "group",
        heading: t("settings.section.search"),
        items: [
          this.integerDefinition("topK", t("settings.topK"), 1, 200),
          this.integerDefinition("maxChunksPerNote", t("settings.maxChunksPerNote"), 1, 20),
          {
            name: t("settings.minScore"),
            control: {
              type: "number",
              key: "minScore",
              min: -1,
              max: 1,
              step: "any",
            },
          },
          { name: t("settings.searchAsYouType"), control: { type: "toggle", key: "searchAsYouType" } },
          this.integerDefinition("searchDebounceMs", t("settings.searchDebounce"), 0, 5000),
          { name: t("settings.showScores"), control: { type: "toggle", key: "showScores" } },
          {
            name: t("settings.language"),
            control: {
              type: "dropdown",
              key: "language",
              options: { auto: t("settings.language.auto"), ja: "日本語", en: "English" },
            },
          },
        ],
      },
      {
        type: "group",
        heading: t("settings.section.advanced"),
        items: [
          this.integerDefinition("readConcurrency", t("settings.readConcurrency"), 1, 16, t("settings.readConcurrency.desc")),
          this.integerDefinition("debounceMs", t("settings.debounce"), 0, 600000, t("settings.debounce.desc")),
        ],
      },
      {
        type: "group",
        heading: t("settings.section.storage"),
        items: [
          {
            name: t("settings.indexRoot"),
            desc: t("settings.indexRoot.desc", { path: this.plugin.indexer.indexRoot }),
            render: (setting) => this.renderIndexRoot(setting),
          },
        ],
      },
    ];
  }

  private integerDefinition(key: string, name: string, min: number, max: number, desc?: string): SettingDefinition {
    return {
      name,
      desc,
      control: {
        type: "number",
        key,
        min,
        max,
        step: 1,
        // Obsidian checks min and max itself.
        validate: (v) => (Number.isInteger(v) ? undefined : t("settings.integerError", { min, max })),
      },
    };
  }

  private transformersDefinitions(visible: () => boolean): SettingDefinition[] {
    const options: Record<string, string> = {};
    for (const id of PRESET_MODEL_IDS) options[id] = id;
    options[CUSTOM_MODEL] = t("settings.transformersModel.custom");
    return [
      {
        name: t("settings.transformersModel"),
        desc: t("settings.transformersModel.desc"),
        visible,
        control: { type: "dropdown", key: "transformersModelChoice", options },
      },
      {
        name: "Hugging Face model id",
        visible: () => visible() && !PRESET_MODEL_IDS.includes(this.s.transformersModelId),
        control: { type: "text", key: "transformersModelId", placeholder: "owner/model" },
      },
      {
        name: t("settings.modelStatus"),
        visible,
        render: (setting) => this.renderModelStatus(setting),
      },
    ];
  }

  private ollamaDefinitions(visible: () => boolean): SettingDefinition[] {
    const s = this.s;
    const local = this.plugin.local;
    return [
      { name: t("settings.ollamaUrl"), desc: t("settings.ollamaUrl.desc"), visible, control: { type: "text", key: "ollamaBaseUrl" } },
      { name: t("settings.ollamaModel"), desc: t("settings.ollamaModel.desc"), visible, control: { type: "text", key: "ollamaModelId" } },
      {
        name: t("settings.testConnection"),
        visible,
        render: (setting) => this.renderTestButton(setting, () => new OllamaProvider(s.ollamaModelId, local.get().ollamaBaseUrl)),
      },
    ];
  }

  private openaiDefinitions(visible: () => boolean): SettingDefinition[] {
    const s = this.s;
    const local = this.plugin.local;
    return [
      {
        name: t("settings.openaiWarning"),
        searchable: false,
        visible,
        render: (setting) => {
          setting.setName("").setDesc(`⚠ ${t("settings.openaiWarning")}`);
          setting.descEl.addClass("svs-warning");
        },
      },
      { name: t("settings.openaiUrl"), desc: t("settings.openaiUrl.desc"), visible, control: { type: "text", key: "openaiBaseUrl" } },
      {
        name: t("settings.openaiKey"),
        desc: t("settings.openaiKey.desc"),
        visible,
        // A text control cannot mask its input, so this row is rendered here.
        render: (setting) => {
          setting.addText((tx) => {
            tx.inputEl.type = "password";
            tx.setValue(local.get().openaiApiKey ?? "").onChange((v) => local.update({ openaiApiKey: v.trim() || undefined }));
          });
        },
      },
      { name: t("settings.openaiModel"), visible, control: { type: "text", key: "openaiModelId" } },
      {
        name: t("settings.testConnection"),
        visible,
        render: (setting) =>
          this.renderTestButton(setting, () => new OpenAICompatibleProvider(s.openaiModelId, local.get().openaiBaseUrl, local.get().openaiApiKey)),
      },
    ];
  }

  /**
   * The chunk sizes keep every keystroke (closing the settings may not fire "change") and are
   * clamped to their mutual limits once editing ends, and again when the settings close (SPEC §8.2).
   */
  private chunkSizeDefinition(key: ChunkSizeKey): SettingDefinition {
    return {
      name: t(`settings.${key}`),
      render: (setting) => {
        setting.addText((tx) => {
          const input = tx.inputEl;
          this.chunkInputs.set(key, input);
          input.type = "number";
          input.min = key === "maxChars" ? "100" : "0";
          input.addEventListener("input", () => {
            if (!Number.isFinite(input.valueAsNumber)) return;
            this.s.chunker[key] = input.valueAsNumber;
            this.updateRebuildNote();
            this.plugin.saveSettings();
          });
          input.addEventListener("change", () => {
            this.syncChunkLimits();
            this.updateRebuildNote();
            this.plugin.saveSettings();
          });
        });
        this.syncChunkLimits();
        return () => {
          this.chunkInputs.delete(key);
        };
      },
    };
  }

  private syncChunkLimits(): void {
    const c = this.s.chunker;
    clampChunkSizes(c);
    const limits = chunkLimits(c.maxChars);
    for (const [key, input] of this.chunkInputs) {
      input.max = String(limits[key]);
      input.value = String(c[key]);
    }
  }

  private updateRebuildNote(): void {
    const note = this.rebuildNote;
    if (!note) return;
    const s = this.s;
    const m = this.plugin.indexer.manifest;
    const differs =
      !!m &&
      (m.chunkerVersion !== CHUNKER_VERSION ||
        m.chunkerParams.maxChars !== s.chunker.maxChars ||
        m.chunkerParams.overlapChars !== s.chunker.overlapChars ||
        (m.chunkerParams.minChars ?? s.chunker.minChars) !== s.chunker.minChars ||
        m.chunkerParams.includeFrontmatter !== s.chunker.includeFrontmatter ||
        m.chunkerParams.includeTitle !== s.chunker.includeTitle);
    note.setDesc(differs ? `⚠ ${t("settings.rebuildNeeded")} — ${t("settings.chunking.rebuild")}` : t("settings.chunking.rebuild"));
    note.descEl.toggleClass("svs-warning", differs);
  }

  // ---- custom rows ----------------------------------------------------------------------

  private renderScopeTree(setting: Setting): () => void {
    setting.settingEl.addClass("svs-scope-setting");
    const treeEl = setting.settingEl.createDiv({ cls: "svs-settings-tree" });
    const tree = new FolderTreeSelector({
      container: treeEl,
      app: this.app,
      getRules: () => this.plugin.settings.indexScope,
      onChange: (r) => {
        this.plugin.settings.indexScope = r;
        this.plugin.saveSettings();
        // SPEC §8.6: chunks outside the new scope are removed immediately.
        this.plugin.indexer.applyIndexScopeRemovals();
        this.plugin.refreshViews();
      },
      getCount: (p) => this.plugin.folderCount(p),
      persistExpandedKey: "settings",
      expandedStore: this.plugin.expandedStore,
      getExcludePatterns: () => this.plugin.settings.excludePatterns,
    });
    tree.render();
    return () => tree.destroy();
  }

  private renderModelStatus(setting: Setting): void {
    const ix = this.plugin.indexer;
    const modelId = this.s.transformersModelId;
    if (this.s.provider !== "transformers") return; // hidden; avoid checking the model files
    if (!modelId) {
      setting.setDesc("—");
      return;
    }
    setting.setDesc("…");
    const provider = new TransformersProvider(modelId, ix.modelStore);
    void provider
      .downloadPlan()
      .then(async (plan) => {
        if (plan.files.length === 0) {
          const spec = await ix.modelStore.specFor(modelId);
          setting.setDesc(t("settings.modelStatus.ok", { size: formatBytes(await ix.modelStore.diskSize(spec)) }));
        } else {
          setting.setDesc(`${t("settings.modelStatus.missing")} (${formatBytes(plan.totalBytes)})`);
          setting.addButton((b) =>
            b.setButtonText(t("view.action.download")).onClick(async () => {
              await this.applyProviderChange();
              await ix.downloadModel();
              this.update();
            }),
          );
        }
      })
      .catch((e: unknown) => setting.setDesc(e instanceof Error ? e.message : String(e)));
  }

  private renderTestButton(setting: Setting, make: () => { init(): Promise<void>; dimensions: number }): void {
    setting.addButton((b) =>
      b.setButtonText(t("settings.testConnection")).onClick(async () => {
        b.setDisabled(true);
        try {
          const p = make();
          await p.init();
          setting.setDesc(t("settings.testOk", { dims: p.dimensions }));
        } catch (e) {
          setting.setDesc(t("settings.testFailed", { error: e instanceof Error ? e.message : String(e) }));
        } finally {
          b.setDisabled(false);
        }
      }),
    );
  }

  private renderIndexRoot(setting: Setting): void {
    const ix = this.plugin.indexer;
    let rootInput = this.plugin.local.get().indexRootOverride ?? "";
    setting
      .addText((tx) =>
        tx
          .setPlaceholder(t("settings.indexRoot.placeholder"))
          .setValue(rootInput)
          .onChange((v) => (rootInput = v.trim())),
      )
      .addButton((b) => b.setButtonText(t("settings.indexRoot.change")).onClick(() => void this.changeIndexRoot(rootInput)))
      .addButton((b) => b.setButtonText(t("settings.indexRoot.reset")).onClick(() => void this.changeIndexRoot("")))
      .addExtraButton((b) =>
        b
          .setIcon("folder-open")
          .setTooltip(t("settings.indexRoot.open"))
          .onClick(() => this.plugin.openInFileManager(ix.indexRoot)),
      );
  }

  private async changeIndexRoot(value: string): Promise<void> {
    const ix = this.plugin.indexer;
    if (value !== "") {
      const problem = validateIndexRoot(value, ix.vaultBasePath(), (p) => path.isAbsolute(p));
      if (problem) {
        // SPEC §4.1: warn (MUST) and refuse (SHOULD).
        new Notice(t("notice.indexRootRejected", { reason: t(`settings.indexRoot.reason.${problem}` as MessageKey) }), 8000);
        return;
      }
    }
    this.plugin.local.update({ indexRootOverride: value || undefined });
    await ix.restart();
    this.update(); // the description shows the new location
  }

  // ---- opening and closing ------------------------------------------------------------------

  /** Re-create the provider now if its configuration changed. */
  private async applyProviderChange(): Promise<void> {
    const now = this.snap();
    if (now.provider !== this.applied.provider) {
      this.applied.provider = now.provider;
      await this.plugin.indexer.initProvider();
    }
  }

  hide(): void {
    super.hide();
    void this.applyOnClose();
  }

  /** Apply changes that are expensive or need confirmation once, when the tab closes. */
  private async applyOnClose(): Promise<void> {
    const ix = this.plugin.indexer;
    clampChunkSizes(this.plugin.settings.chunker); // a value may still be mid-edit
    const before = this.applied;
    const now = this.snap();
    this.applied = now;
    await this.plugin.flushSettings();
    if (now.provider !== before.provider) {
      await ix.initProvider(); // re-evaluates the manifest (may require a rebuild)
    } else if (ix.manifest && (ix.status.kind === "needs-rebuild" || (ix.status.kind === "ready" && ix.mismatchReasons(ix.manifest).length > 0))) {
      await ix.evaluateIndex(); // chunker settings changed
    }
    if (now.filters !== before.filters) {
      ix.refreshFilters();
      ix.applyIndexScopeRemovals();
    }
    if (now.maxFileSizeKB !== before.maxFileSizeKB && ix.store && ix.active) {
      ix.queue.pushMany([...ix.store.files.values()].filter((r) => (r.size > now.maxFileSizeKB * 1024) !== (r.status === "skipped")).map((r) => ({ kind: "upsert" as const, path: r.path })));
    }
    if (now.filters !== before.filters || !rulesEqual(now.indexScope, before.indexScope)) {
      await ix.confirmAndAddPending();
    }
    this.plugin.refreshViews();
  }
}
