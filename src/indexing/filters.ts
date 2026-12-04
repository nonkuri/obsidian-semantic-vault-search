// File eligibility rules (SPEC §8.1). Pure logic.

/** Folders never shown or indexed, besides Obsidian's configuration folder. */
const BASE_HIDDEN_FOLDERS = [".trash", ".git"];
let hiddenFolders = new Set(BASE_HIDDEN_FOLDERS);

/** Hide the vault's configuration folder (`Vault#configDir`; the user can rename it). */
export function setConfigDir(configDir: string): void {
  hiddenFolders = new Set([...BASE_HIDDEN_FOLDERS, configDir]);
}

/** Convert a glob (`**`, `*`, `?`) to a RegExp matching a vault-relative path. */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  const g = glob.trim().replace(/^\.?\//, "");
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "*") {
      if (g[i + 1] === "*") {
        // "**/" matches zero or more directories; "**" alone matches anything
        if (g[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`, "i");
}

export function compileExcludePatterns(patterns: string[]): (path: string) => boolean {
  const res = patterns.filter((p) => p.trim() !== "").map(globToRegExp);
  if (res.length === 0) return () => false;
  return (path: string) => {
    // A folder path matches "a/**" style patterns when tested with a trailing slash.
    return res.some((r) => r.test(path) || r.test(path + "/"));
  };
}

/** True if any folder component of the path is always hidden (config folder, .trash, .git). */
export function inHiddenFolder(path: string): boolean {
  return path.split("/").some((part, i, arr) => i < arr.length - 1 && hiddenFolders.has(part));
}

export function isHiddenFolderPath(folderPath: string): boolean {
  return folderPath.split("/").some((part) => hiddenFolders.has(part));
}

const CONFLICT_RE = / \((\d+)\)\.md$/;

/** Google Drive conflict copy: "Note (1).md" while "Note.md" exists in the same folder. */
export function isDriveConflictCopy(path: string, exists: (p: string) => boolean): boolean {
  if (!CONFLICT_RE.test(path)) return false;
  return exists(path.replace(CONFLICT_RE, ".md"));
}

export interface EligibilityOptions {
  excludePatterns: string[];
  excludeDriveConflictCopies: boolean;
}

/** Static eligibility (extension, hidden folders, patterns, conflict copies). Scope is separate. */
export function compileEligibility(
  opts: EligibilityOptions,
  exists: (p: string) => boolean,
): (path: string) => boolean {
  const excluded = compileExcludePatterns(opts.excludePatterns);
  return (path: string) => {
    if (!path.toLowerCase().endsWith(".md")) return false;
    if (inHiddenFolder(path)) return false;
    if (excluded(path)) return false;
    if (opts.excludeDriveConflictCopies && isDriveConflictCopy(path, exists)) return false;
    return true;
  };
}
