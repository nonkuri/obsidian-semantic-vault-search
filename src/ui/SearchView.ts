// Right-sidebar search panel (SPEC §9.4).

import { ItemView, Keymap, setIcon, TFile, type WorkspaceLeaf } from "obsidian";
import { t } from "../i18n";
import { isAbortError } from "../embedding/EmbeddingProvider";
import { formatBytes } from "../embedding/modelStore";
import { FolderTreeSelector } from "../scope/FolderTreeSelector";
import { displayState, effectiveState, rulesEqual, type ScopeRules } from "../scope/ScopeRules";
import type { SearchHit, SearchHitChunk } from "../search/SearchEngine";
import type SemanticVaultSearchPlugin from "../main";
import { promptText } from "./dialogs";

export const VIEW_TYPE_SEARCH = "semantic-vault-search-view";

export class SearchView extends ItemView {
  private inputEl!: HTMLInputElement;
  private scopeHeaderEl!: HTMLElement;
  private scopeBodyEl!: HTMLElement;
  private presetSelect!: HTMLSelectElement;
  private stateEl!: HTMLElement;
  private resultsEl!: HTMLElement;
  private tree: FolderTreeSelector | null = null;
  private scopeOpen = false;
  private debounceTimer: number | null = null;
  private abort: AbortController | null = null;
  private lastQuery = "";
  private lastVector: Float32Array | null = null;
  private excludePaths: string[] = [];
  private lastHits: SearchHit[] | null = null;
  private lastStoreVersion = -1;
  private refreshTimer: number | null = null;
  private unsubscribe: (() => void) | null = null;
  private relatedTo: string | null = null;

  constructor(
    leaf: WorkspaceLeaf,
    private readonly plugin: SemanticVaultSearchPlugin,
  ) {
    super(leaf);
  }

  getViewType(): string {
    return VIEW_TYPE_SEARCH;
  }

  getDisplayText(): string {
    return t("view.title");
  }

  getIcon(): string {
    return "search";
  }

  async onOpen(): Promise<void> {
    const root = this.contentEl;
    root.empty();
    root.addClass("svs-view");

    // 1. query input
    const inputWrap = root.createDiv({ cls: "svs-search-input search-input-container" });
    this.inputEl = inputWrap.createEl("input", { type: "search", attr: { placeholder: t("view.placeholder"), spellcheck: "false" } });
    this.inputEl.addEventListener("input", () => this.onInput());
    this.inputEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        this.runSearch(this.inputEl.value, true);
      }
    });

    // 2. search scope
    const scope = root.createDiv({ cls: "svs-scope" });
    this.scopeHeaderEl = scope.createDiv({ cls: "svs-scope-header", attr: { role: "button", tabindex: "0", "aria-label": t("view.scopeToggle") } });
    this.scopeHeaderEl.addEventListener("click", () => this.setScopeOpen(!this.scopeOpen));
    this.scopeHeaderEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        this.setScopeOpen(!this.scopeOpen);
      }
    });
    this.scopeBodyEl = scope.createDiv({ cls: "svs-scope-body" });
    const presetRow = this.scopeBodyEl.createDiv({ cls: "svs-preset-row" });
    this.presetSelect = presetRow.createEl("select", { cls: "dropdown svs-preset-select", attr: { "aria-label": t("view.preset") } });
    this.presetSelect.addEventListener("change", () => void this.onPresetSelected());
    const treeEl = this.scopeBodyEl.createDiv({ cls: "svs-scope-tree" });
    this.tree = new FolderTreeSelector({
      container: treeEl,
      app: this.app,
      getRules: () => this.plugin.settings.searchScope,
      onChange: (r) => this.onScopeChanged(r),
      isDisabled: (p) => displayState(this.plugin.settings.indexScope, p) === "unchecked",
      getCount: (p) => this.plugin.folderCount(p),
      persistExpandedKey: "search-view",
      expandedStore: this.plugin.expandedStore,
      getExcludePatterns: () => this.plugin.settings.excludePatterns,
    });
    this.tree.render();
    this.setScopeOpen(false);

    // 3/4. state + results
    this.stateEl = root.createDiv({ cls: "svs-state" });
    this.resultsEl = root.createDiv({ cls: "svs-results" });

    this.unsubscribe = this.plugin.indexer.onChange(() => this.scheduleRefresh());
    this.renderPresets();
    this.updateScopeSummary();
    this.renderState();
    this.renderResults();
  }

  async onClose(): Promise<void> {
    this.unsubscribe?.();
    this.abort?.abort();
    this.tree?.destroy();
    if (this.debounceTimer) window.clearTimeout(this.debounceTimer);
    if (this.refreshTimer) window.clearTimeout(this.refreshTimer);
  }

  // ---- external hooks -----------------------------------------------------------------

  /** Vault folders changed. */
  refreshTree(): void {
    this.tree?.refresh();
  }

  /** Settings changed (scope, language, index scope …). */
  refreshAll(): void {
    this.tree?.refreshNow();
    this.renderPresets();
    this.updateScopeSummary();
    this.renderState();
    this.rerunWithLastVector();
  }

  focusInput(): void {
    this.inputEl?.focus();
  }

  setQuery(q: string): void {
    this.relatedTo = null;
    this.excludePaths = [];
    this.inputEl.value = q;
    this.inputEl.placeholder = t("view.placeholder");
    this.runSearch(q, true);
  }

  showRelated(file: TFile, vector: Float32Array): void {
    this.abort?.abort();
    this.relatedTo = file.path;
    this.inputEl.value = "";
    this.inputEl.placeholder = t("view.relatedTo", { name: file.basename });
    this.lastQuery = "";
    this.lastVector = vector;
    this.excludePaths = [file.path];
    this.rerunWithLastVector();
  }

  // ---- scope --------------------------------------------------------------------------

  private setScopeOpen(open: boolean): void {
    this.scopeOpen = open;
    this.scopeBodyEl.toggleClass("is-collapsed", !open);
    this.updateScopeSummary();
  }

  private updateScopeSummary(): void {
    const el = this.scopeHeaderEl;
    if (!el) return;
    el.empty();
    const icon = el.createSpan({ cls: "svs-scope-chevron" });
    setIcon(icon, this.scopeOpen ? "chevron-down" : "chevron-right");
    const s = this.plugin.settings;
    const folders = this.plugin.allFolderPaths().filter((p) => displayState(s.indexScope, p) !== "unchecked");
    const selected = folders.filter((p) => effectiveState(s.searchScope, p) === "include").length;
    const all = selected === folders.length && effectiveState(s.searchScope, "") === "include";
    el.createSpan({ text: all ? t("view.scopeAll") : t("view.scope", { selected, total: folders.length }) });
  }

  private onScopeChanged(rules: ScopeRules): void {
    this.plugin.settings.searchScope = rules;
    this.plugin.saveSettings(); // debounced (SPEC §14.3)
    this.presetSelect.value = this.matchingPresetIndex();
    this.updateScopeSummary();
    this.rerunWithLastVector(); // no re-embedding (SPEC A.3)
  }

  private matchingPresetIndex(): string {
    const presets = this.plugin.settings.searchScopePresets;
    const i = presets.findIndex((p) => rulesEqual(p.scope, this.plugin.settings.searchScope));
    return i >= 0 ? String(i) : "";
  }

  private renderPresets(): void {
    const sel = this.presetSelect;
    if (!sel) return;
    sel.empty();
    sel.createEl("option", { value: "", text: t("view.presetNone") });
    this.plugin.settings.searchScopePresets.forEach((p, i) => sel.createEl("option", { value: String(i), text: p.name }));
    sel.createEl("option", { value: "__save", text: t("view.presetSave") });
    const cur = this.matchingPresetIndex();
    if (cur !== "") {
      sel.createEl("option", { value: "__rename", text: t("view.presetRename") });
      sel.createEl("option", { value: "__delete", text: t("view.presetDelete") });
    }
    sel.value = cur;
  }

  private async onPresetSelected(): Promise<void> {
    const v = this.presetSelect.value;
    const settings = this.plugin.settings;
    const cur = this.matchingPresetIndex();
    if (v === "__save") {
      const name = await promptText(this.app, { title: t("view.presetSave"), label: t("view.presetName") });
      if (name) {
        const existing = settings.searchScopePresets.findIndex((p) => p.name === name);
        const preset = { name, scope: { rules: { ...settings.searchScope.rules } } };
        if (existing >= 0) settings.searchScopePresets[existing] = preset;
        else settings.searchScopePresets.push(preset);
        this.plugin.onPresetsChanged();
      }
    } else if (v === "__rename" && cur !== "") {
      const p = settings.searchScopePresets[Number(cur)];
      const name = await promptText(this.app, { title: t("view.presetRename"), label: t("view.presetName"), value: p.name });
      if (name) {
        p.name = name;
        this.plugin.onPresetsChanged();
      }
    } else if (v === "__delete" && cur !== "") {
      settings.searchScopePresets.splice(Number(cur), 1);
      this.plugin.onPresetsChanged();
    } else if (v !== "") {
      this.applyPreset(Number(v));
      return;
    }
    this.renderPresets();
  }

  applyPreset(index: number): void {
    const p = this.plugin.settings.searchScopePresets[index];
    if (!p) return;
    this.plugin.settings.searchScope = { rules: { ...p.scope.rules } };
    this.plugin.saveSettings();
    this.tree?.updateStates();
    this.renderPresets();
    this.updateScopeSummary();
    this.rerunWithLastVector();
  }

  // ---- searching ----------------------------------------------------------------------

  private onInput(): void {
    if (this.debounceTimer) window.clearTimeout(this.debounceTimer);
    if (!this.plugin.settings.searchAsYouType) return;
    this.debounceTimer = window.setTimeout(() => this.runSearch(this.inputEl.value, false), this.plugin.settings.searchDebounceMs);
  }

  private runSearch(query: string, force: boolean): void {
    if (this.debounceTimer) window.clearTimeout(this.debounceTimer);
    const q = query.trim();
    if (!force && q === this.lastQuery && this.lastHits) return;
    this.relatedTo = null;
    this.excludePaths = [];
    this.inputEl.placeholder = t("view.placeholder");
    this.abort?.abort();
    this.lastQuery = q;
    if (q === "") {
      this.lastVector = null;
      this.lastHits = null;
      this.renderResults();
      return;
    }
    if (!this.plugin.indexer.searchable) {
      this.lastVector = null;
      this.lastHits = null;
      this.renderState();
      this.renderResults();
      return;
    }
    const ctrl = new AbortController();
    this.abort = ctrl;
    this.resultsEl.empty();
    this.resultsEl.createDiv({ cls: "svs-muted svs-pad", text: t("view.searching") });
    this.plugin.indexer
      .embedQuery(q, ctrl.signal)
      .then((vec) => {
        if (ctrl.signal.aborted || !vec) return;
        this.lastVector = vec;
        this.rerunWithLastVector();
      })
      .catch((e) => {
        if (isAbortError(e) || ctrl.signal.aborted) return;
        this.resultsEl.empty();
        this.resultsEl.createDiv({ cls: "svs-error svs-pad", text: (e as Error).message });
      });
  }

  private rerunWithLastVector(): void {
    if (!this.lastVector || !this.resultsEl) return;
    const ix = this.plugin.indexer;
    if (!ix.store || ix.store.dim !== this.lastVector.length) {
      this.lastHits = null;
      this.renderResults();
      return;
    }
    this.lastHits = ix.search(this.lastVector, { scope: this.plugin.settings.searchScope, excludePaths: this.excludePaths });
    this.lastStoreVersion = ix.store.version;
    this.renderResults();
  }

  /** Coalesce indexer updates. */
  private scheduleRefresh(): void {
    if (this.refreshTimer) return;
    this.refreshTimer = window.setTimeout(() => {
      this.refreshTimer = null;
      this.renderState();
      this.tree?.updateStates();
      this.updateScopeSummary();
      const ix = this.plugin.indexer;
      if (this.lastVector && ix.store && ix.store.version !== this.lastStoreVersion) this.rerunWithLastVector();
      else if (!this.lastHits) this.renderResults();
    }, 1000);
  }

  // ---- rendering ----------------------------------------------------------------------

  private renderState(): void {
    const el = this.stateEl;
    if (!el) return;
    el.empty();
    const ix = this.plugin.indexer;
    const st = ix.status;
    const msg = (text: string) => el.createDiv({ cls: "svs-state-msg", text });
    const btn = (text: string, onClick: () => void, cta = true) => {
      const b = el.createEl("button", { text, cls: cta ? "mod-cta" : "" });
      b.addEventListener("click", onClick);
      return b;
    };
    switch (st.kind) {
      case "loading":
        msg(t("view.state.loading"));
        return;
      case "no-index":
        msg(t("view.state.noIndex", { count: ix.targetFiles().length }));
        if (!ix.readOnly && ix.providerReady) btn(t("view.action.createIndex"), () => void ix.createIndex());
        return;
      case "needs-model":
        msg(t("view.state.needsModel", { size: formatBytes(st.bytes) }));
        btn(t("view.action.download"), () => void ix.downloadModel());
        return;
      case "downloading": {
        msg(t("view.state.downloading", { loaded: formatBytes(st.loaded), total: formatBytes(st.total) }));
        const bar = el.createEl("progress", { cls: "svs-progress" });
        bar.max = st.total || 1;
        bar.value = st.loaded;
        return;
      }
      case "provider-error":
        msg(t("view.state.providerError", { error: st.error }));
        btn(t("view.action.retry"), () => void ix.initProvider());
        btn(t("view.action.openSettings"), () => this.plugin.openSettings(), false);
        return;
      case "needs-rebuild":
        msg(t("view.state.needsRebuild", { reason: st.reasons.map((r) => t(r)).join(", ") }));
        if (!ix.readOnly) btn(t("view.action.rebuild"), () => void ix.rebuild());
        return;
      case "ready":
        break;
    }
    if (ix.readOnly) msg(t("view.state.readOnly"));
    const q = ix.queueProgress();
    if (q.phase === "blocked") {
      msg(t("view.state.blocked", { error: q.error ?? "" }));
      btn(t("view.action.retry"), () => this.plugin.setPaused(false));
    } else if (ix.queue.paused && ix.queue.size > 0) {
      msg(t("view.state.paused", { count: ix.queue.size }));
      btn(t("view.action.resume"), () => this.plugin.setPaused(false), false);
    } else if (q.phase === "reading" || q.phase === "embedding") {
      const line = el.createDiv({ cls: "svs-state-msg svs-muted" });
      line.setText(t(q.phase === "reading" ? "status.reading" : "status.indexing", { done: q.done, total: q.total }).replace(/^SVS: /, ""));
      const bar = el.createEl("progress", { cls: "svs-progress" });
      bar.max = q.total || 1;
      bar.value = q.done;
    }
  }

  private renderResults(): void {
    const el = this.resultsEl;
    if (!el) return;
    el.empty();
    if (!this.lastHits) {
      if (this.plugin.indexer.searchable && !this.lastVector) el.createDiv({ cls: "svs-muted svs-pad", text: t("view.typeToSearch") });
      return;
    }
    if (this.relatedTo) {
      const f = this.app.vault.getAbstractFileByPath(this.relatedTo);
      el.createDiv({ cls: "svs-related-header", text: t("view.relatedTo", { name: f instanceof TFile ? f.basename : this.relatedTo }) });
    }
    if (this.lastHits.length === 0) {
      el.createDiv({ cls: "svs-muted svs-pad", text: t("view.noResults") });
      return;
    }
    for (const hit of this.lastHits) this.renderHit(el, hit);
  }

  private renderHit(parent: HTMLElement, hit: SearchHit): void {
    const file = this.app.vault.getAbstractFileByPath(hit.path);
    const name = file instanceof TFile ? file.basename : hit.path.replace(/\.md$/i, "").split("/").pop() ?? hit.path;
    const folder = hit.path.includes("/") ? hit.path.slice(0, hit.path.lastIndexOf("/")) : "";
    const item = parent.createDiv({ cls: "svs-result" });
    const head = item.createDiv({ cls: "svs-result-head", attr: { draggable: "true" } });
    const title = head.createDiv({ cls: "svs-result-title" });
    title.createSpan({ cls: "svs-result-name", text: name });
    if (this.plugin.settings.showScores) head.createSpan({ cls: "svs-result-score", text: hit.score.toFixed(2) });
    if (folder) item.createDiv({ cls: "svs-result-folder", text: folder });

    head.addEventListener("click", (e) => void this.plugin.openHit(hit.path, null, Keymap.isModEvent(e)));
    head.addEventListener("mouseover", (e) => this.hoverPreview(e, head, hit.path));
    head.addEventListener("dragstart", (e) => this.startDrag(e, hit.path));

    const chunksEl = item.createDiv({ cls: "svs-result-chunks" });
    for (const c of hit.chunks) this.renderChunk(chunksEl, hit.path, c);
  }

  private renderChunk(parent: HTMLElement, path: string, c: SearchHitChunk): void {
    const el = parent.createDiv({ cls: "svs-chunk" });
    if (c.headingPath.length > 0) el.createDiv({ cls: "svs-chunk-heading", text: c.headingPath.join(" › ") });
    el.createDiv({ cls: "svs-chunk-preview", text: displayPreview(c.preview) });
    if (this.plugin.settings.showScores) el.setAttr("title", c.score.toFixed(3));
    el.addEventListener("click", (e) => void this.plugin.openHit(path, c, Keymap.isModEvent(e)));
  }

  private hoverPreview(event: MouseEvent, targetEl: HTMLElement, path: string): void {
    this.app.workspace.trigger("hover-link", {
      event,
      source: VIEW_TYPE_SEARCH,
      hoverParent: this,
      targetEl,
      linktext: path,
      sourcePath: "",
    });
  }

  private startDrag(e: DragEvent, path: string): void {
    const file = this.app.vault.getAbstractFileByPath(path);
    const dm = (this.app as unknown as { dragManager?: { dragFile(e: DragEvent, f: TFile): unknown; onDragStart(e: DragEvent, d: unknown): void } }).dragManager;
    if (!(file instanceof TFile) || !dm?.dragFile || !dm.onDragStart) return;
    dm.onDragStart(e, dm.dragFile(e, file));
  }
}

/** Preview text for display: heading lines are already shown as the heading path. */
export function displayPreview(preview: string): string {
  const body = preview
    .split("\n")
    .filter((l) => !/^#{1,6}\s/.test(l.trim()))
    .join(" ");
  return (body.trim() || preview).replace(/\s+/g, " ").trim();
}
