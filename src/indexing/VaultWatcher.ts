// Subscribes to vault events after layout-ready (SPEC §8.4) and forwards them to the
// indexer and to the scope-rule maintenance (SPEC §6.5).

import { TFile, TFolder, type Plugin, type TAbstractFile } from "obsidian";
import type { Indexer } from "./Indexer";

export interface VaultWatcherCallbacks {
  onFolderRenamed(oldPath: string, newPath: string): void;
  onFolderDeleted(path: string): void;
  /** Any create/delete/rename that changes the folder tree or file set. */
  onStructureChanged(): void;
}

export class VaultWatcher {
  constructor(
    private readonly plugin: Plugin,
    private readonly indexer: Indexer,
    private readonly cb: VaultWatcherCallbacks,
  ) {}

  register(): void {
    const { vault } = this.plugin.app;
    this.plugin.registerEvent(
      vault.on("create", (f: TAbstractFile) => {
        this.indexer.vaultVersion++;
        if (f instanceof TFile) this.indexer.onFileChanged(f.path);
        this.cb.onStructureChanged();
      }),
    );
    this.plugin.registerEvent(
      vault.on("modify", (f: TAbstractFile) => {
        if (f instanceof TFile) this.indexer.onFileChanged(f.path);
      }),
    );
    this.plugin.registerEvent(
      vault.on("delete", (f: TAbstractFile) => {
        this.indexer.vaultVersion++;
        if (f instanceof TFile) this.indexer.onFileDeleted(f.path);
        else if (f instanceof TFolder) {
          this.indexer.onFolderDeleted(f.path);
          this.cb.onFolderDeleted(f.path);
        }
        this.cb.onStructureChanged();
      }),
    );
    this.plugin.registerEvent(
      vault.on("rename", (f: TAbstractFile, oldPath: string) => {
        this.indexer.vaultVersion++;
        if (f instanceof TFile) this.indexer.onFileRenamed(oldPath, f.path);
        else if (f instanceof TFolder) {
          this.indexer.onFolderRenamed(oldPath, f.path);
          this.cb.onFolderRenamed(oldPath, f.path);
        }
        this.cb.onStructureChanged();
      }),
    );
  }
}
