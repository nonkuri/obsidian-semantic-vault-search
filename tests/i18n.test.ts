import { describe, expect, it } from "vitest";
import { resolveLanguage, setLanguage, t } from "../src/i18n";

describe("language", () => {
  it("auto follows Obsidian's UI language", () => {
    expect(resolveLanguage("auto", "ja")).toBe("ja");
    expect(resolveLanguage("auto", "ja-JP")).toBe("ja");
    expect(resolveLanguage("auto", "en")).toBe("en");
    expect(resolveLanguage("auto", "zh-tw")).toBe("en");
    expect(resolveLanguage("auto", "")).toBe("en");
    expect(resolveLanguage("auto", null)).toBe("en");
  });

  it("an explicit choice wins over the UI language", () => {
    expect(resolveLanguage("en", "ja")).toBe("en");
    expect(resolveLanguage("ja", "en")).toBe("ja");
  });

  it("switches the messages", () => {
    setLanguage("auto", "ja");
    expect(t("settings.language")).toBe("表示言語");
    setLanguage("auto", "en");
    expect(t("settings.language")).toBe("Language");
  });
});
