// Pure scope-rule logic (SPEC §6). No Obsidian dependencies.

export type ScopeState = "include" | "exclude";
export type CheckState = "checked" | "unchecked" | "indeterminate";

export interface ScopeRules {
  /** Folder path (vault-relative, "/"-separated, no trailing "/", root = "") → explicit state. */
  rules: Record<string, ScopeState>;
}

/** Parent folder of a folder path; the parent of a top-level folder is the root "". */
export function parentFolder(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i);
}

/** Folder that contains the given file path. */
export function fileFolder(filePath: string): string {
  return parentFolder(filePath);
}

function rootState(rules: ScopeRules): ScopeState {
  return rules.rules[""] ?? "include";
}

/** State of a folder: the rule of the nearest ancestor (self included) that has one. */
export function effectiveState(rules: ScopeRules, folderPath: string): ScopeState {
  let p = folderPath;
  while (p !== "") {
    const s = rules.rules[p];
    if (s !== undefined) return s;
    p = parentFolder(p);
  }
  return rootState(rules);
}

export function isFileInScope(rules: ScopeRules, filePath: string): boolean {
  return effectiveState(rules, fileFolder(filePath)) === "include";
}

function isStrictDescendant(path: string, ancestor: string): boolean {
  if (ancestor === "") return path !== "";
  return path.startsWith(ancestor + "/");
}

function isSelfOrDescendant(path: string, ancestor: string): boolean {
  return path === ancestor || isStrictDescendant(path, ancestor);
}

export function displayState(rules: ScopeRules, folderPath: string): CheckState {
  const eff = effectiveState(rules, folderPath);
  for (const [key, state] of Object.entries(rules.rules)) {
    if (state !== eff && isStrictDescendant(key, folderPath)) return "indeterminate";
  }
  return eff === "include" ? "checked" : "unchecked";
}

function withRoot(rules: Record<string, ScopeState>): ScopeRules {
  if (rules[""] === undefined) rules[""] = "include";
  return { rules };
}

export function toggle(rules: ScopeRules, folderPath: string): ScopeRules {
  const newState: ScopeState = displayState(rules, folderPath) === "checked" ? "exclude" : "include";
  const next: Record<string, ScopeState> = {};
  for (const [key, state] of Object.entries(rules.rules)) {
    if (!isStrictDescendant(key, folderPath)) next[key] = state;
  }
  next[folderPath] = newState;
  const result = withRoot(next);
  if (folderPath !== "" && newState === effectiveState(result, parentFolder(folderPath))) {
    delete result.rules[folderPath];
  }
  return result;
}

export function selectAll(): ScopeRules {
  return { rules: { "": "include" } };
}

export function selectNone(): ScopeRules {
  return { rules: { "": "exclude" } };
}

export function selectOnly(folderPath: string): ScopeRules {
  if (folderPath === "") return selectAll();
  return { rules: { "": "exclude", [folderPath]: "include" } };
}

export function renamePath(rules: ScopeRules, oldPath: string, newPath: string): ScopeRules {
  if (oldPath === "" || oldPath === newPath) return { rules: { ...rules.rules } };
  const next: Record<string, ScopeState> = {};
  // Keep untouched keys first, then apply renamed keys (they win on collision).
  const renamed: [string, ScopeState][] = [];
  for (const [key, state] of Object.entries(rules.rules)) {
    if (isSelfOrDescendant(key, oldPath)) renamed.push([newPath + key.slice(oldPath.length), state]);
    else next[key] = state;
  }
  for (const [key, state] of renamed) next[key] = state;
  return normalize(withRoot(next));
}

export function removePath(rules: ScopeRules, path: string): ScopeRules {
  if (path === "") return { rules: { ...rules.rules } };
  const next: Record<string, ScopeState> = {};
  for (const [key, state] of Object.entries(rules.rules)) {
    if (!isSelfOrDescendant(key, path)) next[key] = state;
  }
  return withRoot(next);
}

/** Remove rules that repeat the state they would inherit anyway. */
export function normalize(rules: ScopeRules): ScopeRules {
  const next: Record<string, ScopeState> = { ...rules.rules };
  if (next[""] === undefined) next[""] = "include";
  // Process from shallow to deep so parents are already normalized.
  const keys = Object.keys(next)
    .filter((k) => k !== "")
    .sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
  const view: ScopeRules = { rules: next };
  for (const key of keys) {
    if (next[key] === effectiveState(view, parentFolder(key))) delete next[key];
  }
  return view;
}

/** Fast matcher for many file paths; results are memoized per folder. */
export function compileMatcher(rules: ScopeRules): (filePath: string) => boolean {
  const snapshot: ScopeRules = { rules: { ...rules.rules } };
  const cache = new Map<string, boolean>();
  return (filePath: string) => {
    const folder = fileFolder(filePath);
    let v = cache.get(folder);
    if (v === undefined) {
      v = effectiveState(snapshot, folder) === "include";
      cache.set(folder, v);
    }
    return v;
  };
}

/** Deep-ish equality on rule maps (after normalization). */
export function rulesEqual(a: ScopeRules, b: ScopeRules): boolean {
  const na = normalize(a).rules;
  const nb = normalize(b).rules;
  const ka = Object.keys(na);
  if (ka.length !== Object.keys(nb).length) return false;
  return ka.every((k) => na[k] === nb[k]);
}

export function cloneRules(r: ScopeRules): ScopeRules {
  return { rules: { ...r.rules } };
}
