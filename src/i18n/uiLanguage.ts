// Obsidian's UI language, for the "auto" language setting.
import { moment } from "obsidian";

/**
 * Obsidian sets Moment's locale to its UI language, including when the language follows the
 * operating system. localStorage "language" is only written when the user picks a language
 * explicitly, so it is a fallback. getLanguage() would be the direct API, but needs Obsidian 1.8.7.
 */
export function obsidianUiLanguage(): string {
  try {
    const locale = moment.locale();
    if (locale) return locale;
  } catch {
    /* fall through */
  }
  try {
    return window.localStorage.getItem("language") ?? "";
  } catch {
    return "";
  }
}
