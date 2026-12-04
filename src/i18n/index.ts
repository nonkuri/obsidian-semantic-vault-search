import en, { type MessageKey, type Messages } from "./en";
import ja from "./ja";

export type { MessageKey };

let current: Messages = en;

/**
 * Resolve the language setting. "auto" follows Obsidian's UI language (see uiLanguage.ts);
 * anything other than Japanese falls back to English.
 */
export function resolveLanguage(lang: "auto" | "ja" | "en", uiLanguage: string | null | undefined): "ja" | "en" {
  if (lang !== "auto") return lang;
  return (uiLanguage ?? "").toLowerCase().startsWith("ja") ? "ja" : "en";
}

export function setLanguage(lang: "auto" | "ja" | "en", uiLanguage: string | null | undefined): void {
  current = resolveLanguage(lang, uiLanguage) === "ja" ? ja : en;
}

export function t(key: MessageKey, vars?: Record<string, string | number>): string {
  let s = current[key] ?? en[key] ?? key;
  if (vars) {
    for (const [k, v] of Object.entries(vars)) s = s.split(`{${k}}`).join(typeof v === "number" ? v.toLocaleString() : v);
  }
  return s;
}
