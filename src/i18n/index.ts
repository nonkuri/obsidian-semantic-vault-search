import en, { type MessageKey, type Messages } from "./en";
import ja from "./ja";

export type { MessageKey };

let current: Messages = en;

/** Resolve "auto" against Obsidian's UI language (localStorage "language"). */
export function setLanguage(lang: "auto" | "ja" | "en"): void {
  let l = lang;
  if (l === "auto") {
    let ui = "en";
    try {
      ui = window.localStorage.getItem("language") || "en";
    } catch {
      /* ignore */
    }
    l = ui.toLowerCase().startsWith("ja") ? "ja" : "en";
  }
  current = l === "ja" ? ja : en;
}

export function t(key: MessageKey, vars?: Record<string, string | number>): string {
  let s = current[key] ?? en[key] ?? key;
  if (vars) {
    for (const [k, v] of Object.entries(vars)) s = s.split(`{${k}}`).join(typeof v === "number" ? v.toLocaleString() : v);
  }
  return s;
}
