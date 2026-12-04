// Vault folder structure → tree model used by FolderTreeSelector (SPEC §7).

import { TFolder, type App } from "obsidian";
import { compileExcludePatterns, isHiddenFolderPath } from "../indexing/filters";

export interface FolderNode {
  path: string; // "" for the root
  name: string;
  parent: FolderNode | null;
  children: FolderNode[];
  depth: number;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export function compareNames(a: string, b: string): number {
  return collator.compare(a, b) || a.localeCompare(b, undefined, { numeric: true });
}

export class FolderTreeModel {
  readonly root: FolderNode;
  readonly byPath = new Map<string, FolderNode>();

  constructor(app: App, excludePatterns: string[]) {
    const excluded = compileExcludePatterns(excludePatterns);
    const rootFolder = app.vault.getRoot();
    this.root = { path: "", name: "", parent: null, children: [], depth: 0 };
    this.byPath.set("", this.root);
    const walk = (folder: TFolder, node: FolderNode) => {
      for (const child of folder.children) {
        if (!(child instanceof TFolder)) continue;
        if (isHiddenFolderPath(child.path) || excluded(child.path)) continue;
        const n: FolderNode = { path: child.path, name: child.name, parent: node, children: [], depth: node.depth + 1 };
        this.byPath.set(n.path, n);
        node.children.push(n);
        walk(child, n);
      }
      node.children.sort((a, b) => compareNames(a.name, b.name));
    };
    walk(rootFolder, this.root);
  }

  get(path: string): FolderNode | undefined {
    return this.byPath.get(path);
  }

  /** All folder paths except the root. */
  allPaths(): string[] {
    return [...this.byPath.keys()].filter((p) => p !== "");
  }

  ancestors(path: string): FolderNode[] {
    const out: FolderNode[] = [];
    let n = this.byPath.get(path)?.parent ?? null;
    while (n) {
      out.push(n);
      n = n.parent;
    }
    return out;
  }

  descendants(node: FolderNode): FolderNode[] {
    const out: FolderNode[] = [];
    const stack = [...node.children];
    while (stack.length) {
      const n = stack.pop() as FolderNode;
      out.push(n);
      stack.push(...n.children);
    }
    return out;
  }
}
