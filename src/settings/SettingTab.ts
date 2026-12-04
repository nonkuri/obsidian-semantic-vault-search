// Settings screen (SPEC §9.6).

import { Notice, PluginSettingTab, Setting } from "obsidian";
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

export class SettingTab extends PluginSettingTab {
  private tree: FolderTreeSelector | null = null;
  private snapshot: Snapshot | null = null;

  constructor(private readonly plugin: SemanticVaultSearchPlugin) {
    super(plugin.app, plugin);
  }

  private snap(): Snapshot {
    const s = this.plugin.settings;
    const l = this.plugin.local.get();
    return {
      provider: JSON.stringify([s.provider, s.transformersModelId, s.ollamaModelId, s.openaiModelId, l.ollamaBaseUrl, l.openaiBaseUrl, l.openaiApiKey ?? ""]),
      filters: JSON.stringify([s.excludePatterns, s.excludeDriveConflictCopies]),
      indexScope: { rules: { ...s.indexScope.rules } },
      maxFileSizeKB: s.maxFileSizeKB,
    };
  }

  display(): void {
    if (!this.snapshot) this.snapshot = this.snap();
    const { containerEl } = this;
    const s = this.plugin.settings;
    const ix = this.plugin.indexer;
    this.tree?.destroy();
    containerEl.empty();
    containerEl.addClass("svs-settings");

    containerEl.createDiv({ cls: "svs-muted", text: t("settings.byline") });

    // ---- provider ----
    new Setting(containerEl).setName(t("settings.section.provider")).setHeading();
    new Setting(containerEl)
      .setName(t("settings.provider"))
      .setDesc(t("settings.provider.desc"))
      .addDropdown((d) =>
        d
          .addOption("transformers", t("settings.provider.transformers"))
          .addOption("ollama", t("settings.provider.ollama"))
          .addOption("openai-compatible", t("settings.provider.openai"))
          .setValue(s.provider)
          .onChange((v) => {
            s.provider = v as ProviderId;
            this.plugin.saveSettings();
            this.display();
          }),
      );

    if (s.provider === "transformers") this.transformersSettings(containerEl);
    else if (s.provider === "ollama") this.ollamaSettings(containerEl);
    else this.openaiSettings(containerEl);

    // ---- index scope ----
    new Setting(containerEl).setName(t("settings.section.scope")).setHeading();
    containerEl.createEl("p", { cls: "setting-item-description", text: t("settings.scope.desc") });
    const treeEl = containerEl.createDiv({ cls: "svs-settings-tree" });
    this.tree = new FolderTreeSelector({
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
    this.tree.render();

    // ---- files ----
    new Setting(containerEl).setName(t("settings.section.files")).setHeading();
    new Setting(containerEl)
      .setName(t("settings.excludePatterns"))
      .setDesc(t("settings.excludePatterns.desc"))
      .addTextArea((ta) => {
        ta.setValue(s.excludePatterns.join("\n")).onChange((v) => {
          s.excludePatterns = v
            .split("\n")
            .map((x) => x.trim())
            .filter(Boolean);
          this.plugin.saveSettings();
        });
        ta.inputEl.rows = 4;
      });
    new Setting(containerEl)
      .setName(t("settings.excludeConflicts"))
      .setDesc(t("settings.excludeConflicts.desc"))
      .addToggle((tg) =>
        tg.setValue(s.excludeDriveConflictCopies).onChange((v) => {
          s.excludeDriveConflictCopies = v;
          this.plugin.saveSettings();
        }),
      );
    this.numberSetting(containerEl, t("settings.maxFileSize"), s.maxFileSizeKB, 1, 100000, (v) => (s.maxFileSizeKB = v));

    // ---- chunking ----
    new Setting(containerEl).setName(t("settings.section.chunking")).setHeading();
    const rebuildNote = containerEl.createEl("p", { cls: "setting-item-description", text: t("settings.chunking.rebuild") });
    const updateRebuildNote = () => {
      const m = ix.manifest;
      const differs =
        !!m &&
        (m.chunkerVersion !== CHUNKER_VERSION ||
          m.chunkerParams.maxChars !== s.chunker.maxChars ||
          m.chunkerParams.overlapChars !== s.chunker.overlapChars ||
          (m.chunkerParams.minChars ?? s.chunker.minChars) !== s.chunker.minChars ||
          m.chunkerParams.includeFrontmatter !== s.chunker.includeFrontmatter ||
          m.chunkerParams.includeTitle !== s.chunker.includeTitle);
      rebuildNote.setText(differs ? `⚠ ${t("settings.rebuildNeeded")} — ${t("settings.chunking.rebuild")}` : t("settings.chunking.rebuild"));
      rebuildNote.toggleClass("svs-warning", differs);
    };
    updateRebuildNote();
    const inputs = new Map<"maxChars" | "overlapChars" | "minChars", HTMLInputElement>();
    const syncLimits = () => {
      clampChunkSizes(s.chunker);
      const limits = chunkLimits(s.chunker.maxChars);
      for (const [key, input] of inputs) {
        input.max = String(limits[key]);
        input.value = String(s.chunker[key]);
      }
    };
    for (const key of ["maxChars", "overlapChars", "minChars"] as const) {
      new Setting(containerEl).setName(t(`settings.${key}`)).addText((tx) => {
        const input = tx.inputEl;
        inputs.set(key, input);
        input.type = "number";
        input.min = key === "maxChars" ? "100" : "0";
        // Keep every keystroke (closing the settings may not fire "change"); the value is
        // clamped once editing ends, and again when the settings close.
        input.addEventListener("input", () => {
          if (!Number.isFinite(input.valueAsNumber)) return;
          s.chunker[key] = input.valueAsNumber;
          updateRebuildNote();
          this.plugin.saveSettings();
        });
        input.addEventListener("change", () => {
          syncLimits();
          updateRebuildNote();
          this.plugin.saveSettings();
        });
      });
    }
    syncLimits();
    new Setting(containerEl).setName(t("settings.includeFrontmatter")).addToggle((tg) =>
      tg.setValue(s.chunker.includeFrontmatter).onChange((v) => {
        s.chunker.includeFrontmatter = v;
        this.plugin.saveSettings();
        updateRebuildNote();
      }),
    );
    new Setting(containerEl).setName(t("settings.includeTitle")).addToggle((tg) =>
      tg.setValue(s.chunker.includeTitle).onChange((v) => {
        s.chunker.includeTitle = v;
        this.plugin.saveSettings();
        updateRebuildNote();
      }),
    );

    // ---- search ----
    new Setting(containerEl).setName(t("settings.section.search")).setHeading();
    this.numberSetting(containerEl, t("settings.topK"), s.topK, 1, 200, (v) => (s.topK = v));
    this.numberSetting(containerEl, t("settings.maxChunksPerNote"), s.maxChunksPerNote, 1, 20, (v) => (s.maxChunksPerNote = v));
    new Setting(containerEl).setName(t("settings.minScore")).addText((tx) =>
      tx.setValue(String(s.minScore)).onChange((v) => {
        const n = Number(v);
        if (Number.isFinite(n) && n >= -1 && n <= 1) {
          s.minScore = n;
          this.plugin.saveSettings();
        }
      }),
    );
    new Setting(containerEl).setName(t("settings.searchAsYouType")).addToggle((tg) =>
      tg.setValue(s.searchAsYouType).onChange((v) => {
        s.searchAsYouType = v;
        this.plugin.saveSettings();
      }),
    );
    this.numberSetting(containerEl, t("settings.searchDebounce"), s.searchDebounceMs, 0, 5000, (v) => (s.searchDebounceMs = v));
    new Setting(containerEl).setName(t("settings.showScores")).addToggle((tg) =>
      tg.setValue(s.showScores).onChange((v) => {
        s.showScores = v;
        this.plugin.saveSettings();
        this.plugin.refreshViews();
      }),
    );
    new Setting(containerEl).setName(t("settings.language")).addDropdown((d) =>
      d
        .addOption("auto", t("settings.language.auto"))
        .addOption("ja", "日本語")
        .addOption("en", "English")
        .setValue(s.language)
        .onChange((v) => {
          s.language = v as PluginSettings["language"];
          setLanguage(s.language, obsidianUiLanguage());
          this.plugin.saveSettings();
          this.plugin.refreshViews();
          this.display();
        }),
    );

    // ---- advanced ----
    new Setting(containerEl).setName(t("settings.section.advanced")).setHeading();
    this.numberSetting(containerEl, t("settings.readConcurrency"), s.readConcurrency, 1, 16, (v) => {
      s.readConcurrency = v;
      ix.updateQueueOptions();
    }, t("settings.readConcurrency.desc"));
    this.numberSetting(containerEl, t("settings.debounce"), s.debounceMs, 0, 600000, (v) => {
      s.debounceMs = v;
      ix.updateQueueOptions();
    }, t("settings.debounce.desc"));

    // ---- storage ----
    new Setting(containerEl).setName(t("settings.section.storage")).setHeading();
    const local = this.plugin.local.get();
    let rootInput = local.indexRootOverride ?? "";
    new Setting(containerEl)
      .setName(t("settings.indexRoot"))
      .setDesc(t("settings.indexRoot.desc", { path: ix.indexRoot }))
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

  private numberSetting(el: HTMLElement, name: string, value: number, min: number, max: number, set: (v: number) => void, desc?: string): void {
    const st = new Setting(el).setName(name).addText((tx) => {
      tx.inputEl.type = "number";
      tx.inputEl.min = String(min);
      tx.inputEl.max = String(max);
      tx.setValue(String(value)).onChange((v) => {
        const n = Math.round(Number(v));
        if (Number.isFinite(n) && n >= min && n <= max) {
          set(n);
          this.plugin.saveSettings();
        }
      });
    });
    if (desc) st.setDesc(desc);
  }

  private transformersSettings(el: HTMLElement): void {
    const s = this.plugin.settings;
    const isPreset = PRESET_MODEL_IDS.includes(s.transformersModelId);
    new Setting(el)
      .setName(t("settings.transformersModel"))
      .setDesc(t("settings.transformersModel.desc"))
      .addDropdown((d) => {
        for (const id of PRESET_MODEL_IDS) d.addOption(id, id);
        d.addOption("__custom", t("settings.transformersModel.custom"));
        d.setValue(isPreset ? s.transformersModelId : "__custom").onChange((v) => {
          if (v !== "__custom") s.transformersModelId = v;
          else if (PRESET_MODEL_IDS.includes(s.transformersModelId)) s.transformersModelId = "";
          this.plugin.saveSettings();
          this.display();
        });
      });
    if (!isPreset) {
      new Setting(el).setName("Hugging Face model id").addText((tx) =>
        tx
          .setPlaceholder("owner/model")
          .setValue(s.transformersModelId)
          .onChange((v) => {
            s.transformersModelId = v.trim();
            this.plugin.saveSettings();
          }),
      );
    }
    const status = new Setting(el).setName(t("settings.modelStatus")).setDesc("…");
    const ix = this.plugin.indexer;
    if (s.transformersModelId) {
      const provider = new TransformersProvider(s.transformersModelId, ix.modelStore);
      void provider
        .downloadPlan()
        .then(async (plan) => {
          if (plan.files.length === 0) {
            const spec = await ix.modelStore.specFor(s.transformersModelId);
            status.setDesc(t("settings.modelStatus.ok", { size: formatBytes(await ix.modelStore.diskSize(spec)) }));
          } else {
            status.setDesc(`${t("settings.modelStatus.missing")} (${formatBytes(plan.totalBytes)})`);
            status.addButton((b) =>
              b.setButtonText(t("view.action.download")).onClick(async () => {
                await this.applyProviderChange();
                await ix.downloadModel();
                this.display();
              }),
            );
          }
        })
        .catch((e) => status.setDesc(String((e as Error).message)));
    }
  }

  private ollamaSettings(el: HTMLElement): void {
    const s = this.plugin.settings;
    const local = this.plugin.local;
    new Setting(el)
      .setName(t("settings.ollamaUrl"))
      .setDesc(t("settings.ollamaUrl.desc"))
      .addText((tx) => tx.setValue(local.get().ollamaBaseUrl).onChange((v) => local.update({ ollamaBaseUrl: v.trim() || "http://127.0.0.1:11434" })));
    new Setting(el)
      .setName(t("settings.ollamaModel"))
      .setDesc(t("settings.ollamaModel.desc"))
      .addText((tx) =>
        tx.setValue(s.ollamaModelId).onChange((v) => {
          s.ollamaModelId = v.trim() || "bge-m3";
          this.plugin.saveSettings();
        }),
      );
    this.testButton(el, () => new OllamaProvider(s.ollamaModelId, local.get().ollamaBaseUrl));
  }

  private openaiSettings(el: HTMLElement): void {
    const s = this.plugin.settings;
    const local = this.plugin.local;
    el.createDiv({ cls: "svs-warning svs-pad", text: `⚠ ${t("settings.openaiWarning")}` });
    new Setting(el)
      .setName(t("settings.openaiUrl"))
      .setDesc(t("settings.openaiUrl.desc"))
      .addText((tx) => tx.setValue(local.get().openaiBaseUrl).onChange((v) => local.update({ openaiBaseUrl: v.trim() || "https://api.openai.com/v1" })));
    new Setting(el)
      .setName(t("settings.openaiKey"))
      .setDesc(t("settings.openaiKey.desc"))
      .addText((tx) => {
        tx.inputEl.type = "password";
        tx.setValue(local.get().openaiApiKey ?? "").onChange((v) => local.update({ openaiApiKey: v.trim() || undefined }));
      });
    new Setting(el).setName(t("settings.openaiModel")).addText((tx) =>
      tx.setValue(s.openaiModelId).onChange((v) => {
        s.openaiModelId = v.trim() || "text-embedding-3-small";
        this.plugin.saveSettings();
      }),
    );
    this.testButton(el, () => new OpenAICompatibleProvider(s.openaiModelId, local.get().openaiBaseUrl, local.get().openaiApiKey));
  }

  private testButton(el: HTMLElement, make: () => { init(): Promise<void>; dimensions: number }): void {
    const st = new Setting(el).setName(t("settings.testConnection"));
    st.addButton((b) =>
      b.setButtonText(t("settings.testConnection")).onClick(async () => {
        b.setDisabled(true);
        try {
          const p = make();
          await p.init();
          st.setDesc(t("settings.testOk", { dims: p.dimensions }));
        } catch (e) {
          st.setDesc(t("settings.testFailed", { error: (e as Error).message }));
        } finally {
          b.setDisabled(false);
        }
      }),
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
    this.display();
  }

  /** Re-create the provider now if its configuration changed. */
  private async applyProviderChange(): Promise<void> {
    const now = this.snap();
    if (this.snapshot && now.provider !== this.snapshot.provider) {
      this.snapshot.provider = now.provider;
      await this.plugin.indexer.initProvider();
    }
  }

  hide(): void {
    this.tree?.destroy();
    this.tree = null;
    void this.applyOnClose();
  }

  /** Apply changes that are expensive or need confirmation once, when the tab closes. */
  private async applyOnClose(): Promise<void> {
    const before = this.snapshot;
    this.snapshot = null;
    if (!before) return;
    const ix = this.plugin.indexer;
    clampChunkSizes(this.plugin.settings.chunker); // a value may still be mid-edit
    const now = this.snap();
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
