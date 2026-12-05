// Index status details (SPEC §9.6).

import { Modal, Setting } from "obsidian";
import { t } from "../i18n";
import { formatBytes } from "../embedding/modelStore";
import type SemanticVaultSearchPlugin from "../main";
import { statusText } from "./StatusBar";

export class IndexStatusModal extends Modal {
  private unsubscribe: (() => void) | null = null;
  private timer: number | null = null;

  constructor(private readonly plugin: SemanticVaultSearchPlugin) {
    super(plugin.app);
  }

  onOpen(): void {
    this.titleEl.setText(t("statusModal.title"));
    void this.draw();
    this.unsubscribe = this.plugin.indexer.onChange(() => {
      if (this.timer) return;
      this.timer = window.setTimeout(() => {
        this.timer = null;
        void this.draw();
      }, 500);
    });
  }

  onClose(): void {
    this.unsubscribe?.();
    if (this.timer) window.clearTimeout(this.timer);
    this.contentEl.empty();
  }

  private async draw(): Promise<void> {
    const ix = this.plugin.indexer;
    const size = ix.storage ? await ix.storage.sizeBytes() : 0;
    const saved = ix.storage ? await ix.savedIndexes().catch(() => []) : [];
    const el = this.contentEl;
    el.empty();
    el.addClass("svs-status-modal");
    const table = el.createEl("table", { cls: "svs-status-table" });
    const row = (k: string, v: string) => {
      const tr = table.createEl("tr");
      tr.createEl("th", { text: k });
      tr.createEl("td", { text: v });
    };
    row(t("statusModal.state"), statusText(ix));
    row(t("statusModal.location"), ix.storage?.dir ?? "");
    row(t("statusModal.provider"), `${ix.settings.provider} / ${ix.provider?.modelId ?? ""}${ix.provider?.dimensions ? ` (${ix.provider.dimensions}d)` : ""}`);
    const skipped = ix.store ? [...ix.store.files.values()].filter((r) => r.status === "skipped").length : 0;
    const notes = ix.indexedNoteCount().toLocaleString();
    row(t("statusModal.notes"), skipped > 0 ? `${notes} ${t("statusModal.skipped", { count: skipped })}` : notes);
    row(t("statusModal.chunks"), (ix.store?.liveCount ?? 0).toLocaleString());
    row(t("statusModal.size"), formatBytes(size));
    row(t("statusModal.updated"), ix.manifest?.updatedAt ? new Date(ix.manifest.updatedAt).toLocaleString() : "—");

    const failed = ix.failedFiles();
    el.createEl("h4", { text: t("statusModal.failed", { count: failed.length }) });
    if (failed.length === 0) el.createEl("p", { cls: "svs-muted", text: t("statusModal.noFailed") });
    else {
      const ul = el.createEl("ul", { cls: "svs-failed-list" });
      for (const f of failed.slice(0, 200)) {
        const li = ul.createEl("li");
        const a = li.createEl("a", { text: f.path, href: "#" });
        a.addEventListener("click", (e) => {
          e.preventDefault();
          void this.plugin.openHit(f.path, null, false);
          this.close();
        });
        if (f.error) li.createDiv({ cls: "svs-muted", text: f.error });
      }
    }

    const actions = new Setting(el);
    if (failed.length > 0 && ix.active) actions.addButton((b) => b.setButtonText(t("statusModal.retryAll")).onClick(() => ix.retryFailed()));
    if (!ix.readOnly) {
      const paused = ix.queue.paused || ix.queue.blocked;
      actions.addButton((b) =>
        b.setButtonText(paused ? t("statusModal.resume") : t("statusModal.pause")).onClick(() => {
          this.plugin.setPaused(!paused);
          void this.draw();
        }),
      );
      if (ix.active) actions.addButton((b) => b.setButtonText(t("statusModal.update")).onClick(() => void ix.reconcile()));
      actions.addButton((b) =>
        b
          .setButtonText(t("statusModal.rebuild"))
          .setDestructive()
          .onClick(() => {
            this.close();
            void ix.rebuild();
          }),
      );
    }
    actions.addButton((b) => b.setButtonText(t("statusModal.openFolder")).onClick(() => this.plugin.openInFileManager(ix.storage?.dir ?? ix.indexRoot)));

    // SPEC §8.8: indexes kept for other models.
    el.createEl("h4", { text: t("statusModal.saved", { count: saved.length }) });
    el.createEl("p", { cls: "svs-muted", text: saved.length > 0 ? t("statusModal.savedDesc") : t("statusModal.noSaved") });
    for (const s of saved) {
      const m = s.manifest;
      const item = new Setting(el)
        .setName(`${m.provider} / ${m.modelId}`)
        .setDesc(t("statusModal.savedItem", { chunks: m.liveCount.toLocaleString(), size: formatBytes(s.bytes), date: new Date(m.updatedAt).toLocaleString() }));
      if (!ix.readOnly) {
        item.addButton((b) =>
          b
            .setButtonText(t("common.delete"))
            .setDestructive()
            .onClick(async () => {
              if (await ix.deleteSavedIndex(s.key, m.modelId)) void this.draw();
            }),
        );
      }
    }
  }
}
