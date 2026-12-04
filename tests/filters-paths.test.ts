import { createHash } from "crypto";
import { readFileSync } from "fs";
import { describe, expect, it } from "vitest";
import { compileEligibility, compileExcludePatterns, globToRegExp, isDriveConflictCopy, setConfigDir } from "../src/indexing/filters";
import { defaultIndexRoot, normalizeBasePath, sanitizeVaultName, validateIndexRoot, vaultKey } from "../src/store/paths";
import { migrateSettings, DEFAULT_SETTINGS } from "../src/settings/settings";
import en from "../src/i18n/en";
import ja from "../src/i18n/ja";

// modelStore imports "obsidian" (types only at runtime would fail), so read the constants from source.
const modelStoreSrc = readFileSync(new URL("../src/embedding/modelStore.ts", import.meta.url), "utf8");

describe("filters", () => {
  it("glob patterns", () => {
    expect(globToRegExp("**/.trash/**").test(".trash/a.md")).toBe(true);
    expect(globToRegExp("**/.trash/**").test("x/.trash/a.md")).toBe(true);
    expect(globToRegExp("Templates/*.md").test("Templates/a.md")).toBe(true);
    expect(globToRegExp("Templates/*.md").test("Templates/sub/a.md")).toBe(false);
    expect(globToRegExp("**/node_modules/**").test("a/node_modules/b/c.md")).toBe(true);
    const ex = compileExcludePatterns(["**/Archive/**"]);
    expect(ex("Archive")).toBe(true); // folder path
    expect(ex("Projects/Archive/x.md")).toBe(true);
    expect(ex("Projects/Archived.md")).toBe(false);
  });

  it("drive conflict copies need the original", () => {
    const exists = (p: string) => p === "Notes/Plan.md";
    expect(isDriveConflictCopy("Notes/Plan (1).md", exists)).toBe(true);
    expect(isDriveConflictCopy("Notes/Other (1).md", exists)).toBe(false);
    const el = compileEligibility({ excludePatterns: [], excludeDriveConflictCopies: true }, exists);
    expect(el("Notes/Plan (1).md")).toBe(false);
    expect(el("Notes/Plan.md")).toBe(true);
    expect(el(".git/x.md")).toBe(false);
    expect(el(".config/x.md")).toBe(true);
    setConfigDir(".config");
    expect(el(".config/x.md")).toBe(false);
    expect(el("a.canvas")).toBe(false);
  });
});

describe("paths", () => {
  it("default index roots per OS", () => {
    expect(defaultIndexRoot({ platform: "win32", env: { LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" }, homedir: "C:\\Users\\u" })).toBe(
      "C:\\Users\\u\\AppData\\Local\\ObsidianSemanticVaultSearch",
    );
    expect(defaultIndexRoot({ platform: "darwin", env: {}, homedir: "/Users/u" })).toBe("/Users/u/Library/Application Support/ObsidianSemanticVaultSearch");
    expect(defaultIndexRoot({ platform: "linux", env: {}, homedir: "/home/u" })).toBe("/home/u/.local/share/obsidian-semantic-vault-search");
    expect(defaultIndexRoot({ platform: "linux", env: { XDG_DATA_HOME: "/data" }, homedir: "/home/u" })).toBe("/data/obsidian-semantic-vault-search");
  });

  it("vault key normalization", () => {
    expect(normalizeBasePath("G:\\My Drive\\Vault\\")).toBe("g:/My Drive/Vault");
    expect(vaultKey("My Vault", "G:\\My Drive\\Vault")).toBe(vaultKey("My Vault", "g:/My Drive/Vault/"));
    expect(vaultKey("My Vault", "G:\\My Drive\\Vault")).not.toBe(vaultKey("My Vault", "H:\\My Drive\\Vault"));
    // SPEC §4.2 character class: "ー" (U+30FC) is outside ァ-ヶ and becomes "_".
    expect(vaultKey("ノート 2026", "/x")).toMatch(/^ノ_ト_2026-[0-9a-f]{12}$/);
    expect(vaultKey("日本語メモ", "/x")).toMatch(/^日本語メモ-[0-9a-f]{12}$/);
    expect(Array.from(sanitizeVaultName("あ".repeat(50)))).toHaveLength(40);
  });

  it("rejects index roots inside the vault or Google Drive", () => {
    const abs = (p: string) => /^([a-z]:[\\/]|\/)/i.test(p);
    const vault = "G:\\My Drive\\Vault";
    expect(validateIndexRoot("G:\\My Drive\\Vault\\.index", vault, abs)).toBe("inside-vault");
    expect(validateIndexRoot("G:\\My Drive", vault, abs)).toBe("contains-vault");
    expect(validateIndexRoot("D:\\GoogleDrive\\idx", vault, abs)).toBe("google-drive");
    expect(validateIndexRoot("D:\\マイドライブ\\idx", vault, abs)).toBe("google-drive");
    expect(validateIndexRoot("relative\\idx", vault, abs)).toBe("not-absolute");
    expect(validateIndexRoot("D:\\Index", vault, abs)).toBeNull();
  });
});

describe("settings & i18n", () => {
  it("migrates empty/partial data to defaults and drops junk", () => {
    expect(migrateSettings(undefined)).toEqual(DEFAULT_SETTINGS);
    const m = migrateSettings({ provider: "nope", topK: 9999, searchScope: { rules: { "": "include", "A/": "exclude", B: "bad" } } });
    expect(m.provider).toBe(DEFAULT_SETTINGS.provider);
    expect(m.topK).toBe(200);
    expect(m.searchScope.rules).toEqual({ "": "include", A: "exclude" });
  });

  it("data.json defaults contain no device-specific values", () => {
    const json = JSON.stringify(DEFAULT_SETTINGS);
    expect(json).not.toMatch(/https?:|apiKey|[A-Z]:\\\\|\/Users\/|indexRoot|paused/i);
  });

  it("ja has exactly the keys of en", () => {
    expect(Object.keys(ja).sort()).toEqual(Object.keys(en).sort());
  });
});

describe("ORT runtime pin", () => {
  it("pinned version and SHA-256 match the bundled onnxruntime-web", () => {
    const pkg = JSON.parse(readFileSync(new URL("../node_modules/onnxruntime-web/package.json", import.meta.url), "utf8")) as { version: string };
    expect(modelStoreSrc).toContain(`ORT_VERSION = "${pkg.version}"`);
    const wasm = readFileSync(new URL("../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm", import.meta.url));
    const sha = createHash("sha256").update(wasm).digest("hex");
    expect(modelStoreSrc).toContain(`ORT_WASM_SHA256 = "${sha}"`);
    expect(modelStoreSrc).toContain(`ORT_WASM_SIZE = ${wasm.byteLength}`);
  });
});
