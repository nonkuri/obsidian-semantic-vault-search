// Obsidian's UI language, for the "auto" language setting.
import { getLanguage } from "obsidian";

/** Obsidian's UI language code (for example "en" or "ja"), also when it follows the operating system. */
export function obsidianUiLanguage(): string {
  try {
    return getLanguage();
  } catch {
    return "";
  }
}
