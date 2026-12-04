// Quick semantic search in a SuggestModal (SPEC §9.5).

import { SuggestModal, type App } from "obsidian";
import { QueryTooLongError } from "../embedding/EmbeddingProvider";
import { t } from "../i18n";
import type { SearchHit } from "../search/SearchEngine";
import type SemanticVaultSearchPlugin from "../main";
import { displayPreview } from "./SearchView";

export class SearchModal extends SuggestModal<SearchHit> {
  private abort: AbortController | null = null;
  private seq = 0;

  constructor(
    app: App,
    private readonly plugin: SemanticVaultSearchPlugin,
  ) {
    super(app);
    this.setPlaceholder(t("modal.placeholder"));
    this.emptyStateText = t("view.noResults");
    this.limit = plugin.settings.topK;
  }

  async getSuggestions(query: string): Promise<SearchHit[]> {
    const ix = this.plugin.indexer;
    const q = query.trim();
    if (!ix.searchable) {
      this.emptyStateText = t("modal.notReady");
      return [];
    }
    this.emptyStateText = t("view.noResults");
    if (q === "") return [];
    const my = ++this.seq;
    this.abort?.abort();
    // Debounce keystrokes: only the latest query is embedded.
    await new Promise((r) => window.setTimeout(r, this.plugin.settings.searchDebounceMs));
    if (my !== this.seq) return [];
    const ctrl = new AbortController();
    this.abort = ctrl;
    try {
      const vec = await ix.embedQuery(q, ctrl.signal);
      if (!vec || my !== this.seq) return [];
      return ix.search(vec, { scope: this.plugin.settings.searchScope });
    } catch (e) {
      if (e instanceof QueryTooLongError && my === this.seq) this.emptyStateText = e.message;
      return [];
    }
  }

  renderSuggestion(hit: SearchHit, el: HTMLElement): void {
    el.addClass("svs-suggestion");
    const name = hit.path.replace(/\.md$/i, "").split("/").pop() ?? hit.path;
    const head = el.createDiv({ cls: "svs-suggestion-head" });
    head.createSpan({ cls: "svs-result-name", text: name });
    if (this.plugin.settings.showScores) head.createSpan({ cls: "svs-result-score", text: hit.score.toFixed(2) });
    const c = hit.chunks[0];
    if (c) el.createDiv({ cls: "svs-suggestion-preview", text: displayPreview(c.preview) });
  }

  onChooseSuggestion(hit: SearchHit, evt: MouseEvent | KeyboardEvent): void {
    void this.plugin.openHit(hit.path, hit.chunks[0] ?? null, evt.ctrlKey || evt.metaKey ? "tab" : false);
  }

  onClose(): void {
    this.abort?.abort();
    super.onClose();
  }
}
