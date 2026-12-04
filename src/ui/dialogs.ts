// Small reusable modals.

import { Modal, Setting, type App } from "obsidian";
import { t } from "../i18n";
import { formatBytes } from "../embedding/modelStore";
import type { DownloadPlan } from "../embedding/TransformersProvider";

export class ConfirmModal extends Modal {
  private resolved = false;
  constructor(
    app: App,
    private readonly opts: { title: string; body: string | DocumentFragment; confirmText: string; warning?: boolean },
    private readonly resolve: (ok: boolean) => void,
  ) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText(this.opts.title);
    if (typeof this.opts.body === "string") this.contentEl.createEl("p", { text: this.opts.body });
    else this.contentEl.appendChild(this.opts.body);
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText(t("common.cancel")).onClick(() => this.finish(false)))
      .addButton((b) => {
        b.setButtonText(this.opts.confirmText).onClick(() => this.finish(true));
        if (this.opts.warning) b.setDestructive().setCta();
        else b.setCta();
      });
  }

  private finish(ok: boolean): void {
    this.resolved = true;
    this.resolve(ok);
    this.close();
  }

  onClose(): void {
    this.contentEl.empty();
    if (!this.resolved) this.resolve(false);
  }
}

export function confirmDialog(app: App, opts: { title: string; body: string | DocumentFragment; confirmText: string; warning?: boolean }): Promise<boolean> {
  return new Promise((resolve) => new ConfirmModal(app, opts, resolve).open());
}

export class TextPromptModal extends Modal {
  private resolved = false;
  constructor(
    app: App,
    private readonly opts: { title: string; label: string; value?: string },
    private readonly resolve: (v: string | null) => void,
  ) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText(this.opts.title);
    let value = this.opts.value ?? "";
    const s = new Setting(this.contentEl).setName(this.opts.label).addText((tx) => {
      tx.setValue(value).onChange((v) => (value = v));
      tx.inputEl.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && value.trim()) this.finish(value.trim());
      });
      window.setTimeout(() => tx.inputEl.focus(), 0);
    });
    s.settingEl.addClass("svs-prompt");
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText(t("common.cancel")).onClick(() => this.finish(null)))
      .addButton((b) =>
        b
          .setButtonText(t("common.save"))
          .setCta()
          .onClick(() => value.trim() && this.finish(value.trim())),
      );
  }

  private finish(v: string | null): void {
    this.resolved = true;
    this.resolve(v);
    this.close();
  }

  onClose(): void {
    this.contentEl.empty();
    if (!this.resolved) this.resolve(null);
  }
}

export function promptText(app: App, opts: { title: string; label: string; value?: string }): Promise<string | null> {
  return new Promise((resolve) => new TextPromptModal(app, opts, resolve).open());
}

/** SPEC §5.3: show sizes and sources before downloading anything. */
export function confirmDownload(app: App, plan: DownloadPlan, dir: string): Promise<boolean> {
  const frag = createFragment((f) => {
    f.createEl("p", { text: t("dialog.download.body", { dir }) });
    const ul = f.createEl("ul", { cls: "svs-download-list" });
    for (const { file } of plan.files) {
      const li = ul.createEl("li");
      li.createEl("code", { text: file.path });
      li.appendText(` — ${formatBytes(file.size)}`);
      li.createDiv({ cls: "svs-muted", text: file.url });
    }
    f.createEl("p", { text: t("dialog.download.total", { size: formatBytes(plan.totalBytes) }) });
  });
  return confirmDialog(app, { title: t("dialog.download.title"), body: frag, confirmText: t("dialog.download.confirm") });
}
