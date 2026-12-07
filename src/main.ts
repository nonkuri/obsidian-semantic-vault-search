// Plugin entry: lifecycle and wiring only. Heavy work starts after onLayoutReady (SPEC §14.2).

import { MarkdownView, Notice, Plugin, TFile, TFolder, type PaneType, type WorkspaceLeaf } from "obsidian";
import { setLanguage, t } from "./i18n";
import { obsidianUiLanguage } from "./i18n/uiLanguage";
import { Indexer } from "./indexing/Indexer";
import { VaultWatcher } from "./indexing/VaultWatcher";
import type { ExpandedStore } from "./scope/FolderTreeSelector";
import { isHiddenFolderPath, compileExcludePatterns, setConfigDir } from "./indexing/filters";
import { removePath, renamePath, type ScopeRules } from "./scope/ScopeRules";
import { LocalSettingsStore } from "./settings/localSettings";
import { migrateSettings, type PluginSettings } from "./settings/settings";
import { SettingTab } from "./settings/SettingTab";
import { confirmDialog, confirmDownload } from "./ui/dialogs";
import { IndexStatusModal } from "./ui/IndexStatusModal";
import { SearchModal } from "./ui/SearchModal";
import { SearchView, VIEW_TYPE_SEARCH } from "./ui/SearchView";
import { StatusBar } from "./ui/StatusBar";

const SETTINGS_SAVE_DEBOUNCE_MS = 500;

export default class SemanticVaultSearchPlugin extends Plugin {
  settings!: PluginSettings;
  local!: LocalSettingsStore;
  indexer!: Indexer;
  expandedStore!: ExpandedStore;
  private statusBar!: StatusBar;
  private saveTimer: number | null = null;
  private presetCommandIds: string[] = [];
  private countCache: { key: string; map: Map<string, { indexed: number; total: number }> } | null = null;
  private folderCache: { key: number; paths: string[] } | null = null;

  async onload(): Promise<void> {
    this.settings = migrateSettings(await this.loadData());
    setLanguage(this.settings.language, obsidianUiLanguage());
    setConfigDir(this.app.vault.configDir);
    this.local = new LocalSettingsStore(this.app);
    this.expandedStore = {
      get: (k) => this.local.get().treeExpanded[k],
      set: (k, paths) => this.local.update({ treeExpanded: { ...this.local.get().treeExpanded, [k]: paths } }),
    };

    this.indexer = new Indexer({
      app: this.app,
      getSettings: () => this.settings,
      local: this.local,
      confirm: (o) => confirmDialog(this.app, o),
      confirmDownload: (plan, dir) => confirmDownload(this.app, plan, dir),
      notice: (m, ms) => new Notice(m, ms),
    });
    // Back online: retry what waits for the network now rather than after the back-off delay.
    this.registerDomEvent(window, "online", () => this.indexer.retryNow());

    this.registerView(VIEW_TYPE_SEARCH, (leaf: WorkspaceLeaf) => new SearchView(leaf, this));
    this.registerHoverLinkSource(VIEW_TYPE_SEARCH, { display: "Semantic Vault Search", defaultMod: true });
    this.addRibbonIcon("search", t("cmd.openSearchView"), () => void this.activateView());

    this.statusBar = new StatusBar(this.addStatusBarItem(), () => this.indexer, () => new IndexStatusModal(this).open());
    this.statusBar.update();
    let statusTimer: number | null = null;
    this.indexer.onChange(() => {
      if (statusTimer) return;
      statusTimer = window.setTimeout(() => {
        statusTimer = null;
        this.statusBar.update();
      }, 250);
    });

    this.addSettingTab(new SettingTab(this));
    this.registerCommands();

    this.app.workspace.onLayoutReady(() => {
      // Subscribe only now: the initial burst of "create" events for existing files is over.
      new VaultWatcher(this, this.indexer, {
        onFolderRenamed: (o, n) => this.updateScopes((r) => renamePath(r, o, n)),
        onFolderDeleted: (p) => this.updateScopes((r) => removePath(r, p)),
        onStructureChanged: () => {
          this.folderCache = null;
          for (const v of this.views()) v.refreshTree();
        },
      }).register();
      void this.indexer.start().catch((e) => console.error("[semantic-vault-search] start failed", e));
    });
  }

  onunload(): void {
    if (this.saveTimer) {
      window.clearTimeout(this.saveTimer);
      this.saveTimer = null;
      void this.saveData(this.settings);
    }
    void this.indexer?.stop();
  }

  // ---- settings -----------------------------------------------------------------------

  /** Debounced save (SPEC §14.3: avoid frequent writes to the Drive-synced data.json). */
  saveSettings(): void {
    if (this.saveTimer) window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => {
      this.saveTimer = null;
      void this.saveData(this.settings);
    }, SETTINGS_SAVE_DEBOUNCE_MS);
  }

  async flushSettings(): Promise<void> {
    if (this.saveTimer) {
      window.clearTimeout(this.saveTimer);
      this.saveTimer = null;
      await this.saveData(this.settings);
    }
  }

  /** SPEC §6.5: keep scope rules in step with folder renames/deletions. */
  private updateScopes(fn: (r: ScopeRules) => ScopeRules): void {
    const s = this.settings;
    s.indexScope = fn(s.indexScope);
    s.searchScope = fn(s.searchScope);
    s.searchScopePresets = s.searchScopePresets.map((p) => ({ ...p, scope: fn(p.scope) }));
    this.saveSettings();
    this.countCache = null;
    this.folderCache = null;
    for (const v of this.views()) v.refreshAll();
  }

  onPresetsChanged(): void {
    this.saveSettings();
    this.registerPresetCommands();
    for (const v of this.views()) v.refreshAll();
  }

  setPaused(paused: boolean): void {
    this.indexer.setPaused(paused);
    new Notice(paused ? t("notice.paused") : t("notice.resumed"));
    this.statusBar.update();
  }

  openSettings(): void {
    const setting = (this.app as unknown as { setting?: { open(): void; openTabById(id: string): void } }).setting;
    setting?.open();
    setting?.openTabById(this.manifest.id);
  }

  openInFileManager(dir: string): void {
    try {
      const electron = (window as unknown as { require: (m: string) => { shell: { openPath(p: string): Promise<string> } } }).require("electron");
      void electron.shell.openPath(dir);
    } catch (e) {
      new Notice(String(e));
    }
  }

  // ---- views --------------------------------------------------------------------------

  views(): SearchView[] {
    return this.app.workspace
      .getLeavesOfType(VIEW_TYPE_SEARCH)
      .map((l) => l.view)
      .filter((v): v is SearchView => v instanceof SearchView);
  }

  refreshViews(): void {
    this.countCache = null;
    this.folderCache = null;
    for (const v of this.views()) v.refreshAll();
    this.statusBar.update();
  }

  async activateView(): Promise<SearchView | null> {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE_SEARCH)[0];
    if (!leaf) {
      const right = workspace.getRightLeaf(false);
      if (!right) return null;
      await right.setViewState({ type: VIEW_TYPE_SEARCH, active: true });
      leaf = right;
    }
    // Resolves once a deferred view has been loaded.
    await workspace.revealLeaf(leaf);
    const view = leaf.view instanceof SearchView ? leaf.view : null;
    view?.focusInput();
    return view;
  }

  /** Open a note; with a chunk, scroll to it and select its lines (SPEC §9.4). */
  async openHit(path: string, chunk: { startLine: number; endLine: number } | null, newLeaf: PaneType | boolean): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) return;
    const leaf = this.app.workspace.getLeaf(newLeaf);
    await leaf.openFile(file, chunk ? { eState: { line: chunk.startLine } } : undefined);
    if (!chunk) return;
    const view = leaf.view;
    if (!(view instanceof MarkdownView)) return;
    if (view.getMode() === "preview") {
      view.setEphemeralState({ line: chunk.startLine });
      return;
    }
    const editor = view.editor;
    const last = Math.max(0, editor.lineCount() - 1);
    const from = { line: Math.min(chunk.startLine, last), ch: 0 };
    const endLine = Math.min(chunk.endLine, last);
    const to = { line: endLine, ch: editor.getLine(endLine).length };
    editor.setSelection(from, to);
    editor.scrollIntoView({ from, to }, true);
    editor.focus();
  }

  // ---- folder data for trees ----------------------------------------------------------

  allFolderPaths(): string[] {
    const key = this.indexer.vaultVersion;
    if (this.folderCache?.key === key) return this.folderCache.paths;
    const excluded = compileExcludePatterns(this.settings.excludePatterns);
    const paths = this.app.vault
      .getAllLoadedFiles()
      .filter((f): f is TFolder => f instanceof TFolder && f.path !== "/" && f.path !== "")
      .map((f) => f.path)
      .filter((p) => !isHiddenFolderPath(p) && !excluded(p));
    this.folderCache = { key, paths };
    return paths;
  }

  /** Notes per folder (recursive): indexed vs eligible total. */
  folderCount(folder: string): { indexed: number; total: number } | undefined {
    const ix = this.indexer;
    const key = `${ix.store?.version ?? -1}:${ix.vaultVersion}:${ix.store ? 1 : 0}`;
    if (this.countCache?.key !== key) {
      const map = new Map<string, { indexed: number; total: number }>();
      const bump = (p: string, field: "indexed" | "total") => {
        let dir = p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "";
        for (;;) {
          let e = map.get(dir);
          if (!e) map.set(dir, (e = { indexed: 0, total: 0 }));
          e[field]++;
          if (dir === "") break;
          dir = dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/")) : "";
        }
      };
      ix.refreshFilters();
      for (const f of ix.eligibleFiles()) bump(f.path, "total");
      if (ix.store) for (const r of ix.store.files.values()) if (r.status === "indexed") bump(r.path, "indexed");
      this.countCache = { key, map };
    }
    return this.countCache.map.get(folder) ?? { indexed: 0, total: 0 };
  }

  // ---- commands -----------------------------------------------------------------------

  private registerCommands(): void {
    this.addCommand({ id: "open-search-view", name: t("cmd.openSearchView"), callback: () => void this.activateView() });
    this.addCommand({ id: "open-search-modal", name: t("cmd.openSearchModal"), callback: () => new SearchModal(this.app, this).open() });
    this.addCommand({
      id: "search-selection",
      name: t("cmd.searchSelection"),
      editorCallback: async (editor) => {
        const sel = editor.getSelection().trim();
        if (!sel) {
          new Notice(t("notice.noSelection"));
          return;
        }
        const view = await this.activateView();
        view?.setQuery(sel);
      },
    });
    this.addCommand({ id: "update-index", name: t("cmd.updateIndex"), callback: () => void this.indexer.reconcile() });
    this.addCommand({ id: "rebuild-index", name: t("cmd.rebuildIndex"), callback: () => void this.indexer.rebuild() });
    this.addCommand({
      id: "toggle-pause-indexing",
      name: t("cmd.togglePause"),
      callback: () => this.setPaused(!(this.indexer.queue.paused || this.indexer.queue.blocked)),
    });
    this.addCommand({ id: "show-index-status", name: t("cmd.showStatus"), callback: () => new IndexStatusModal(this).open() });
    this.addCommand({
      id: "find-related-notes",
      name: t("cmd.findRelated"),
      callback: async () => {
        const file = this.app.workspace.getActiveFile();
        if (!file) {
          new Notice(t("notice.noActiveNote"));
          return;
        }
        const vec = this.indexer.noteVector(file.path);
        if (!vec) {
          new Notice(t("notice.notIndexedYet"));
          return;
        }
        const view = await this.activateView();
        view?.showRelated(file, vec);
      },
    });
    this.registerPresetCommands();
  }

  /** SPEC §7.4 (MAY): one command per search-scope preset. */
  private registerPresetCommands(): void {
    const commands = (this.app as unknown as { commands?: { removeCommand?(id: string): void } }).commands;
    for (const id of this.presetCommandIds) commands?.removeCommand?.(`${this.manifest.id}:${id}`);
    this.presetCommandIds = [];
    this.settings.searchScopePresets.forEach((p, i) => {
      const id = `switch-search-scope-${i}`;
      this.addCommand({
        id,
        name: t("cmd.switchPreset", { name: p.name }),
        callback: async () => {
          const view = (await this.activateView()) ?? null;
          if (view) view.applyPreset(i);
          else {
            this.settings.searchScope = { rules: { ...p.scope.rules } };
            this.saveSettings();
          }
        },
      });
      this.presetCommandIds.push(id);
    });
  }
}
