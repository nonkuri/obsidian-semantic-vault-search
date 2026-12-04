// Status bar item (SPEC §9.6).

import { t } from "../i18n";
import type { Indexer } from "../indexing/Indexer";

export function statusText(ix: Indexer): string {
  const st = ix.status;
  switch (st.kind) {
    case "loading":
      return t("status.loading");
    case "needs-model":
      return t("status.needsModel");
    case "downloading":
      return t("status.downloading", { percent: st.total > 0 ? Math.floor((st.loaded / st.total) * 100) : 0 });
    case "provider-error":
      return t("status.providerError");
    case "needs-rebuild":
      return t("status.needsRebuild");
    case "no-index":
      return t("status.noIndex");
    case "ready":
      break;
  }
  if (ix.readOnly) return t("status.readOnly");
  const q = ix.queueProgress();
  if (q.phase === "blocked") return t("status.providerError");
  if (ix.queue.paused) return t("status.paused");
  if (q.phase === "reading") return t("status.reading", { done: q.done, total: q.total });
  if (q.phase === "embedding") return t("status.indexing", { done: q.done, total: q.total });
  const failed = ix.failedFiles().length;
  if (failed > 0) return t("status.errors", { count: failed });
  return t("status.ready", { notes: ix.indexedNoteCount() });
}

export class StatusBar {
  private last = "";
  constructor(
    private readonly el: HTMLElement,
    private readonly indexer: () => Indexer,
    onClick: () => void,
  ) {
    el.addClass("svs-statusbar", "mod-clickable");
    el.addEventListener("click", onClick);
  }

  update(): void {
    const text = statusText(this.indexer());
    if (text !== this.last) {
      this.last = text;
      this.el.setText(text);
    }
  }
}
