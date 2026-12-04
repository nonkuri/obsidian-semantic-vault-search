// Device-local settings (SPEC §9.3), stored in Obsidian's per-vault localStorage.
// Paths, URLs, API keys and the paused state live here, never in data.json.

import type { App } from "obsidian";

export interface LocalSettings {
  indexRootOverride?: string;
  ollamaBaseUrl: string;
  openaiBaseUrl: string;
  openaiApiKey?: string;
  indexingPaused: boolean;
  treeExpanded: Record<string, string[]>;
  /** vaultKey of a previous index the user chose to adopt (SPEC §4.2). */
  adoptedFromKey?: string;
}

export const DEFAULT_LOCAL_SETTINGS: LocalSettings = {
  ollamaBaseUrl: "http://127.0.0.1:11434",
  openaiBaseUrl: "https://api.openai.com/v1",
  indexingPaused: false,
  treeExpanded: {},
};

const KEY = "semantic-vault-search:local";

interface LocalStorageApp {
  loadLocalStorage(key: string): string | null;
  saveLocalStorage(key: string, data: unknown | null): void;
}

export class LocalSettingsStore {
  private data: LocalSettings;
  constructor(private readonly app: App) {
    this.data = this.read();
  }

  private read(): LocalSettings {
    const a = this.app as unknown as LocalStorageApp;
    let raw: unknown = null;
    try {
      const v = a.loadLocalStorage(KEY);
      raw = typeof v === "string" ? JSON.parse(v) : v;
    } catch {
      raw = null;
    }
    const r = (raw && typeof raw === "object" ? raw : {}) as Partial<LocalSettings>;
    return {
      ...DEFAULT_LOCAL_SETTINGS,
      ...r,
      treeExpanded: { ...(r.treeExpanded ?? {}) },
    };
  }

  get(): LocalSettings {
    return this.data;
  }

  update(patch: Partial<LocalSettings>): void {
    this.data = { ...this.data, ...patch };
    (this.app as unknown as LocalStorageApp).saveLocalStorage(KEY, JSON.stringify(this.data));
  }
}
