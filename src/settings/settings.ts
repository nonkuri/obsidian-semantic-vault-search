// Synced plugin settings (data.json, SPEC §9.2). Must never contain device-specific values.

import { DEFAULT_CHUNKER_PARAMS, type ChunkerParams } from "../indexing/Chunker";
import { normalize, type ScopeRules } from "../scope/ScopeRules";

export type ProviderId = "transformers" | "ollama" | "openai-compatible";

export interface ScopePreset {
  name: string;
  scope: ScopeRules;
}

export interface PluginSettings {
  settingsVersion: 1;
  provider: ProviderId;
  transformersModelId: string;
  ollamaModelId: string;
  openaiModelId: string;
  chunker: ChunkerParams;
  indexScope: ScopeRules;
  searchScope: ScopeRules;
  searchScopePresets: ScopePreset[];
  excludePatterns: string[];
  excludeDriveConflictCopies: boolean;
  maxFileSizeKB: number;
  debounceMs: number;
  readConcurrency: number;
  topK: number;
  minScore: number;
  maxChunksPerNote: number;
  searchAsYouType: boolean;
  searchDebounceMs: number;
  showScores: boolean;
  language: "auto" | "ja" | "en";
}

export const DEFAULT_SETTINGS: PluginSettings = {
  settingsVersion: 1,
  // SPEC §5.2 default. The §5.4 fallback (Ollama) was considered and rejected: see docs/decisions.md D-001.
  provider: "transformers",
  // Japanese-first default; multilingual-e5 stays as a preset for English-heavy vaults (docs/decisions.md D-013).
  transformersModelId: "sirasagi62/ruri-v3-30m-ONNX",
  ollamaModelId: "bge-m3",
  openaiModelId: "text-embedding-3-small",
  chunker: { ...DEFAULT_CHUNKER_PARAMS },
  indexScope: { rules: { "": "include" } },
  searchScope: { rules: { "": "include" } },
  searchScopePresets: [],
  excludePatterns: ["**/.trash/**", "**/node_modules/**"],
  excludeDriveConflictCopies: true,
  maxFileSizeKB: 1024,
  debounceMs: 3000,
  readConcurrency: 2,
  topK: 20,
  minScore: 0,
  maxChunksPerNote: 3,
  searchAsYouType: true,
  searchDebounceMs: 400,
  showScores: true,
  language: "auto",
};

function sanitizeScope(raw: unknown, fallback: ScopeRules): ScopeRules {
  if (!raw || typeof raw !== "object" || !("rules" in raw)) return { rules: { ...fallback.rules } };
  const rules: ScopeRules["rules"] = {};
  for (const [k, v] of Object.entries((raw as ScopeRules).rules ?? {})) {
    if (v === "include" || v === "exclude") rules[k.replace(/\/+$/, "")] = v;
  }
  return normalize({ rules });
}

const num = (v: unknown, d: number, min: number, max: number): number =>
  typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : d;

export function chunkLimits(maxChars: number) {
  return { maxChars: 8000, overlapChars: Math.min(2000, Math.floor(maxChars / 2)), minChars: Math.min(1000, maxChars) };
}

/** Merge loaded data with defaults and migrate older versions. */
export function migrateSettings(raw: unknown): PluginSettings {
  const d = DEFAULT_SETTINGS;
  const r = (raw && typeof raw === "object" ? raw : {}) as Partial<PluginSettings> & Record<string, unknown>;
  // settingsVersion 1 is the first version; future migrations go here, keyed on r.settingsVersion.
  const provider: ProviderId = r.provider === "transformers" || r.provider === "ollama" || r.provider === "openai-compatible" ? r.provider : d.provider;
  const ch = (r.chunker ?? {}) as Partial<ChunkerParams>;
  const maxChars = Math.round(num(ch.maxChars, d.chunker.maxChars, 100, 8000));
  const limits = chunkLimits(maxChars);
  return {
    settingsVersion: 1,
    provider,
    transformersModelId: typeof r.transformersModelId === "string" && r.transformersModelId ? r.transformersModelId : d.transformersModelId,
    ollamaModelId: typeof r.ollamaModelId === "string" && r.ollamaModelId ? r.ollamaModelId : d.ollamaModelId,
    openaiModelId: typeof r.openaiModelId === "string" && r.openaiModelId ? r.openaiModelId : d.openaiModelId,
    chunker: {
      maxChars,
      overlapChars: Math.min(limits.overlapChars, Math.round(num(ch.overlapChars, d.chunker.overlapChars, 0, limits.overlapChars))),
      minChars: Math.round(num(ch.minChars, d.chunker.minChars, 0, limits.minChars)),
      includeFrontmatter: typeof ch.includeFrontmatter === "boolean" ? ch.includeFrontmatter : d.chunker.includeFrontmatter,
      includeTitle: typeof ch.includeTitle === "boolean" ? ch.includeTitle : d.chunker.includeTitle,
    },
    indexScope: sanitizeScope(r.indexScope, d.indexScope),
    searchScope: sanitizeScope(r.searchScope, d.searchScope),
    searchScopePresets: Array.isArray(r.searchScopePresets)
      ? r.searchScopePresets
          .filter((p) => p && typeof p.name === "string")
          .map((p) => ({ name: p.name, scope: sanitizeScope(p.scope, d.searchScope) }))
      : [],
    excludePatterns: Array.isArray(r.excludePatterns) ? r.excludePatterns.filter((x) => typeof x === "string") : [...d.excludePatterns],
    excludeDriveConflictCopies: typeof r.excludeDriveConflictCopies === "boolean" ? r.excludeDriveConflictCopies : d.excludeDriveConflictCopies,
    maxFileSizeKB: num(r.maxFileSizeKB, d.maxFileSizeKB, 1, 100_000),
    debounceMs: num(r.debounceMs, d.debounceMs, 0, 600_000),
    readConcurrency: Math.round(num(r.readConcurrency, d.readConcurrency, 1, 16)),
    topK: Math.round(num(r.topK, d.topK, 1, 200)),
    minScore: num(r.minScore, d.minScore, -1, 1),
    maxChunksPerNote: Math.round(num(r.maxChunksPerNote, d.maxChunksPerNote, 1, 20)),
    searchAsYouType: typeof r.searchAsYouType === "boolean" ? r.searchAsYouType : d.searchAsYouType,
    searchDebounceMs: num(r.searchDebounceMs, d.searchDebounceMs, 0, 5000),
    showScores: typeof r.showScores === "boolean" ? r.showScores : d.showScores,
    language: r.language === "ja" || r.language === "en" || r.language === "auto" ? r.language : d.language,
  };
}

export function activeModelId(s: PluginSettings): string {
  switch (s.provider) {
    case "transformers":
      return s.transformersModelId;
    case "ollama":
      return s.ollamaModelId;
    case "openai-compatible":
      return s.openaiModelId;
  }
}
