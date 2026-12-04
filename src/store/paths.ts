// Index location resolution (SPEC §4.1, §4.2). Pure functions; OS details are passed in.

import { createHash } from "crypto";
import * as path from "path";

export interface PlatformInfo {
  platform: string; // process.platform
  env: Record<string, string | undefined>;
  homedir: string;
}

export function defaultIndexRoot(p: PlatformInfo): string {
  if (p.platform === "win32") {
    const base = p.env.LOCALAPPDATA || path.win32.join(p.homedir, "AppData", "Local");
    return path.win32.join(base, "ObsidianSemanticVaultSearch");
  }
  if (p.platform === "darwin") {
    return path.posix.join(p.homedir, "Library", "Application Support", "ObsidianSemanticVaultSearch");
  }
  const xdg = p.env.XDG_DATA_HOME && p.env.XDG_DATA_HOME.trim() !== "" ? p.env.XDG_DATA_HOME : path.posix.join(p.homedir, ".local", "share");
  return path.posix.join(xdg, "obsidian-semantic-vault-search");
}

/** Normalize an absolute path for hashing/comparison: "/" separators, lower-case drive, no trailing "/". */
export function normalizeBasePath(p: string): string {
  let s = p.replace(/\\/g, "/");
  s = s.replace(/^([A-Za-z]):/, (_m, d: string) => `${d.toLowerCase()}:`);
  while (s.length > 1 && s.endsWith("/") && !/^[a-z]:\/$/.test(s)) s = s.slice(0, -1);
  return s;
}

export function sanitizeVaultName(name: string): string {
  return Array.from(name.replace(/[^A-Za-z0-9_\-ぁ-んァ-ヶ一-龠]/g, "_")).slice(0, 40).join("");
}

export function vaultKey(vaultName: string, vaultBasePath: string): string {
  const h = createHash("sha256").update(normalizeBasePath(vaultBasePath), "utf8").digest("hex").slice(0, 12);
  return `${sanitizeVaultName(vaultName)}-${h}`;
}

const DRIVE_MARKERS = ["google drive", "googledrive", "my drive", "マイドライブ"];

export type IndexRootProblem = "inside-vault" | "contains-vault" | "google-drive" | "not-absolute";

/** Check a user-provided INDEX_ROOT. Returns null if acceptable. */
export function validateIndexRoot(candidate: string, vaultBasePath: string, isAbsolute: (p: string) => boolean): IndexRootProblem | null {
  if (!isAbsolute(candidate)) return "not-absolute";
  const c = normalizeBasePath(candidate);
  const v = normalizeBasePath(vaultBasePath);
  const ci = c.toLowerCase();
  const vi = v.toLowerCase();
  if (ci === vi || ci.startsWith(vi + "/")) return "inside-vault";
  if (vi.startsWith(ci + "/")) return "contains-vault";
  if (DRIVE_MARKERS.some((m) => ci.includes(m))) return "google-drive";
  return null;
}
