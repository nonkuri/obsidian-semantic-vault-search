// Tri-state folder tree with checkboxes (SPEC §7). Used by the settings tab (index scope)
// and by the search view (search scope).

import { Menu, setIcon, type App } from "obsidian";
import { t } from "../i18n";
import { FolderTreeModel, type FolderNode } from "./FolderTreeModel";
import { displayState, selectAll, selectNone, selectOnly, toggle, type CheckState, type ScopeRules } from "./ScopeRules";

export interface ExpandedStore {
  get(key: string): string[] | undefined;
  set(key: string, paths: string[]): void;
}

export interface FolderTreeSelectorOptions {
  container: HTMLElement;
  app: App;
  getRules: () => ScopeRules;
  onChange: (rules: ScopeRules) => void;
  isDisabled?: (folderPath: string) => boolean;
  getCount?: (folderPath: string) => { indexed: number; total: number } | undefined;
  initiallyExpanded?: string[];
  persistExpandedKey?: string;
  /** Where expanded state is persisted (device-local settings). */
  expandedStore?: ExpandedStore;
  /** Folder exclude patterns (SPEC §9.2); matching folders are hidden. */
  getExcludePatterns?: () => string[];
}

interface RowRefs {
  node: FolderNode;
  item: HTMLElement; // role=treeitem
  row: HTMLElement;
  toggle: HTMLElement;
  checkbox: HTMLInputElement;
  badge: HTMLElement | null;
  childrenEl: HTMLElement;
  childrenRendered: boolean;
}

export class FolderTreeSelector {
  private model!: FolderTreeModel;
  private expanded = new Set<string>();
  private rows = new Map<string, RowRefs>();
  private rootEl: HTMLElement | null = null;
  private treeEl: HTMLElement | null = null;
  private filterInput: HTMLInputElement | null = null;
  private filter = "";
  private visible: Set<string> | null = null; // filter result (matches + ancestors)
  private focused = "";
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly opts: FolderTreeSelectorOptions) {
    const persisted = opts.persistExpandedKey ? opts.expandedStore?.get(opts.persistExpandedKey) : undefined;
    for (const p of persisted ?? opts.initiallyExpanded ?? [""]) this.expanded.add(p);
    this.expanded.add("");
  }

  // ---- public API ---------------------------------------------------------------------

  render(): void {
    this.model = new FolderTreeModel(this.opts.app, this.opts.getExcludePatterns?.() ?? []);
    const c = this.opts.container;
    c.empty();
    this.rootEl = c.createDiv({ cls: "svs-tree" });
    const header = this.rootEl.createDiv({ cls: "svs-tree-header" });
    this.filterInput = header.createEl("input", { type: "search", cls: "svs-tree-filter", attr: { placeholder: `🔍 ${t("tree.filter")}` } });
    this.filterInput.value = this.filter;
    this.filterInput.addEventListener("input", () => this.setFilter(this.filterInput?.value ?? ""));
    const all = header.createEl("button", { text: t("tree.selectAll"), cls: "svs-tree-btn" });
    all.addEventListener("click", () => this.apply(selectAll()));
    const none = header.createEl("button", { text: t("tree.selectNone"), cls: "svs-tree-btn" });
    none.addEventListener("click", () => this.apply(selectNone()));

    this.treeEl = this.rootEl.createDiv({ cls: "svs-tree-body", attr: { role: "tree", tabindex: "0" } });
    this.treeEl.addEventListener("keydown", (e) => this.onKeyDown(e));
    this.treeEl.addEventListener("focus", () => this.focusRow(this.focused, false));
    this.renderTree();
  }

  /** Rebuild after the vault's folder structure changed (debounced 200 ms). */
  refresh(): void {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      this.refreshNow();
    }, 200);
  }

  refreshNow(): void {
    if (!this.treeEl) return;
    const scroll = this.treeEl.scrollTop;
    this.model = new FolderTreeModel(this.opts.app, this.opts.getExcludePatterns?.() ?? []);
    if (this.filter) this.computeVisible();
    this.renderTree();
    this.treeEl.scrollTop = scroll;
  }

  /** Re-read rules/counts/disabled state without rebuilding the structure. */
  updateStates(): void {
    for (const r of this.rows.values()) this.paintRow(r);
  }

  destroy(): void {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.opts.container.empty();
    this.rows.clear();
    this.rootEl = null;
    this.treeEl = null;
  }

  // ---- rendering ----------------------------------------------------------------------

  private renderTree(): void {
    if (!this.treeEl) return;
    this.treeEl.empty();
    this.rows.clear();
    this.renderNode(this.model.root, this.treeEl);
    if (!this.model.get(this.focused)) this.focused = "";
  }

  private isExpanded(node: FolderNode): boolean {
    if (this.visible) return true; // filtering: show every visible branch
    return this.expanded.has(node.path);
  }

  private childrenOf(node: FolderNode): FolderNode[] {
    if (!this.visible) return node.children;
    return node.children.filter((c) => this.visible?.has(c.path));
  }

  private renderNode(node: FolderNode, parentEl: HTMLElement): void {
    const item = parentEl.createDiv({ cls: "svs-tree-item", attr: { role: "treeitem", "aria-level": String(node.depth + 1) } });
    const row = item.createDiv({ cls: "svs-tree-row", attr: { tabindex: "-1" } });
    row.style.setProperty("--svs-depth", String(node.depth));
    const toggleEl = row.createSpan({ cls: "svs-tree-toggle" });
    const checkbox = row.createEl("input", { type: "checkbox", cls: "svs-tree-check" });
    checkbox.tabIndex = -1;
    const label = row.createSpan({ cls: "svs-tree-name", text: node.path === "" ? t("tree.root") : node.name });
    const badge = this.opts.getCount ? row.createSpan({ cls: "svs-tree-count" }) : null;
    const childrenEl = item.createDiv({ cls: "svs-tree-children", attr: { role: "group" } });
    const refs: RowRefs = { node, item, row, toggle: toggleEl, checkbox, badge, childrenEl, childrenRendered: false };
    this.rows.set(node.path, refs);

    toggleEl.addEventListener("click", (e) => {
      e.stopPropagation();
      this.setExpanded(node, !this.isExpanded(node));
    });
    label.addEventListener("click", () => {
      this.focused = node.path;
      this.focusRow(node.path);
      if (this.childrenOf(node).length > 0) this.setExpanded(node, !this.isExpanded(node));
    });
    checkbox.addEventListener("change", () => {
      this.focused = node.path;
      this.onToggle(node.path);
    });
    row.addEventListener("contextmenu", (e) => this.openMenu(e, node));
    row.addEventListener("mousedown", () => (this.focused = node.path));

    this.paintRow(refs);
    if (this.isExpanded(node)) this.renderChildren(refs);
  }

  private renderChildren(refs: RowRefs): void {
    if (refs.childrenRendered) return;
    refs.childrenRendered = true;
    for (const child of this.childrenOf(refs.node)) this.renderNode(child, refs.childrenEl);
  }

  private paintRow(r: RowRefs): void {
    const { node } = r;
    const hasChildren = this.childrenOf(node).length > 0;
    const expanded = hasChildren && this.isExpanded(node);
    r.toggle.empty();
    r.toggle.toggleClass("is-leaf", !hasChildren);
    if (hasChildren) setIcon(r.toggle, expanded ? "chevron-down" : "chevron-right");
    if (hasChildren) r.item.setAttr("aria-expanded", String(expanded));
    else r.item.removeAttribute("aria-expanded");
    r.childrenEl.toggleClass("is-collapsed", !expanded);

    const state: CheckState = displayState(this.opts.getRules(), node.path);
    r.checkbox.checked = state === "checked";
    r.checkbox.indeterminate = state === "indeterminate";
    r.item.setAttr("aria-checked", state === "checked" ? "true" : state === "unchecked" ? "false" : "mixed");

    const disabled = this.opts.isDisabled?.(node.path) ?? false;
    r.checkbox.disabled = disabled;
    r.row.toggleClass("is-disabled", disabled);
    if (disabled) r.row.setAttr("title", t("view.notIndexedTooltip"));
    else r.row.removeAttribute("title");
    r.item.setAttr("aria-disabled", String(disabled));

    if (r.badge) {
      const c = this.opts.getCount?.(node.path);
      r.badge.setText(c ? c.indexed.toLocaleString() : "");
      if (c) r.badge.setAttr("title", t("tree.countTooltip", { indexed: c.indexed, total: c.total }));
    }
    r.row.toggleClass("is-focused", this.focused === node.path);
  }

  private setExpanded(node: FolderNode, expand: boolean): void {
    if (this.visible) return; // the filtered view is always fully expanded
    if (node.children.length === 0) return;
    if (expand) this.expanded.add(node.path);
    else this.expanded.delete(node.path);
    const refs = this.rows.get(node.path);
    if (refs) {
      if (expand) this.renderChildren(refs);
      this.paintRow(refs);
    }
    this.persistExpanded();
  }

  private setExpandedDeep(node: FolderNode, expand: boolean): void {
    const all = [node, ...this.model.descendants(node)].filter((n) => n.children.length > 0);
    for (const n of all) {
      if (expand) this.expanded.add(n.path);
      else if (n.path !== "") this.expanded.delete(n.path);
    }
    if (!expand && node.path === "") this.expanded.delete("");
    this.persistExpanded();
    this.renderTree();
    this.focusRow(node.path);
  }

  private persistExpanded(): void {
    if (this.opts.persistExpandedKey && this.opts.expandedStore) {
      this.opts.expandedStore.set(this.opts.persistExpandedKey, [...this.expanded]);
    }
  }

  // ---- interaction --------------------------------------------------------------------

  private onToggle(path: string): void {
    if (this.opts.isDisabled?.(path)) {
      this.paintPath(path);
      return;
    }
    const next = toggle(this.opts.getRules(), path);
    this.opts.onChange(next);
    this.repaintAround(path);
  }

  private apply(rules: ScopeRules): void {
    this.opts.onChange(rules);
    this.updateStates();
  }

  private paintPath(path: string): void {
    const r = this.rows.get(path);
    if (r) this.paintRow(r);
  }

  /** Repaint the toggled node, its rendered descendants and its ancestors only. */
  private repaintAround(path: string): void {
    const node = this.model.get(path);
    if (!node) return this.updateStates();
    this.paintPath(path);
    for (const d of this.model.descendants(node)) this.paintPath(d.path);
    for (const a of this.model.ancestors(path)) this.paintPath(a.path);
  }

  private openMenu(e: MouseEvent, node: FolderNode): void {
    e.preventDefault();
    const menu = new Menu();
    menu.addItem((i) =>
      i
        .setTitle(t("tree.onlyThis"))
        .setIcon("check-square")
        .onClick(() => this.apply(selectOnly(node.path))),
    );
    menu.addItem((i) =>
      i
        .setTitle(t("tree.expandAll"))
        .setIcon("chevrons-up-down")
        .onClick(() => this.setExpandedDeep(node, true)),
    );
    menu.addItem((i) =>
      i
        .setTitle(t("tree.collapseAll"))
        .setIcon("chevrons-down-up")
        .onClick(() => this.setExpandedDeep(node, false)),
    );
    menu.showAtMouseEvent(e);
  }

  private setFilter(q: string): void {
    this.filter = q.trim();
    if (this.filter === "") this.visible = null;
    else this.computeVisible();
    this.renderTree();
  }

  private computeVisible(): void {
    const q = this.filter.toLowerCase();
    const vis = new Set<string>([""]);
    for (const p of this.model.allPaths()) {
      const n = this.model.get(p) as FolderNode;
      if (n.name.toLowerCase().includes(q)) {
        vis.add(p);
        for (const a of this.model.ancestors(p)) vis.add(a.path);
      }
    }
    this.visible = vis;
  }

  // ---- keyboard -----------------------------------------------------------------------

  private visibleRows(): RowRefs[] {
    const out: RowRefs[] = [];
    const walk = (n: FolderNode) => {
      const r = this.rows.get(n.path);
      if (!r) return;
      out.push(r);
      if (this.isExpanded(n)) for (const c of this.childrenOf(n)) walk(c);
    };
    walk(this.model.root);
    return out;
  }

  private focusRow(path: string, takeFocus = true): void {
    const prev = this.rows.get(this.focused);
    prev?.row.removeClass("is-focused");
    this.focused = path;
    const r = this.rows.get(path);
    if (!r) return;
    r.row.addClass("is-focused");
    r.row.scrollIntoView({ block: "nearest" });
    if (takeFocus) this.treeEl?.focus({ preventScroll: true });
  }

  private onKeyDown(e: KeyboardEvent): void {
    const rows = this.visibleRows();
    if (rows.length === 0) return;
    let idx = rows.findIndex((r) => r.node.path === this.focused);
    if (idx < 0) idx = 0;
    const cur = rows[idx];
    switch (e.key) {
      case "ArrowDown":
        this.focusRow(rows[Math.min(rows.length - 1, idx + 1)].node.path);
        break;
      case "ArrowUp":
        this.focusRow(rows[Math.max(0, idx - 1)].node.path);
        break;
      case "ArrowRight":
        if (this.childrenOf(cur.node).length > 0 && !this.isExpanded(cur.node)) this.setExpanded(cur.node, true);
        else if (this.childrenOf(cur.node).length > 0) this.focusRow(this.childrenOf(cur.node)[0].path);
        break;
      case "ArrowLeft":
        if (this.isExpanded(cur.node) && cur.node.children.length > 0 && !this.visible) this.setExpanded(cur.node, false);
        else if (cur.node.parent) this.focusRow(cur.node.parent.path);
        break;
      case " ":
      case "Enter":
        this.onToggle(cur.node.path);
        break;
      case "Home":
        this.focusRow(rows[0].node.path);
        break;
      case "End":
        this.focusRow(rows[rows.length - 1].node.path);
        break;
      default:
        return;
    }
    e.preventDefault();
    e.stopPropagation();
  }
}
