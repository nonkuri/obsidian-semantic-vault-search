import { describe, expect, it } from "vitest";
import {
  compileMatcher,
  displayState,
  effectiveState,
  isFileInScope,
  normalize,
  removePath,
  renamePath,
  selectAll,
  selectNone,
  selectOnly,
  toggle,
  type ScopeRules,
} from "../src/scope/ScopeRules";

const R = (rules: ScopeRules["rules"]): ScopeRules => ({ rules });

describe("ScopeRules", () => {
  it("root include → every file in scope", () => {
    const r = R({ "": "include" });
    for (const p of ["a.md", "A/x.md", "A/B/C/d.md"]) expect(isFileInScope(r, p)).toBe(true);
  });

  it("excluded folder excludes its descendants only", () => {
    const r = R({ "": "include", A: "exclude" });
    expect(isFileInScope(r, "A/x.md")).toBe(false);
    expect(isFileInScope(r, "A/B/y.md")).toBe(false);
    expect(isFileInScope(r, "C/z.md")).toBe(true);
    expect(isFileInScope(r, "root.md")).toBe(true);
  });

  it("re-included subfolder and indeterminate display", () => {
    const r = R({ "": "include", A: "exclude", "A/B": "include" });
    expect(isFileInScope(r, "A/B/y.md")).toBe(true);
    expect(isFileInScope(r, "A/x.md")).toBe(false);
    expect(displayState(r, "A")).toBe("indeterminate");
    expect(displayState(r, "")).toBe("indeterminate");
    expect(displayState(r, "A/B")).toBe("checked");
    expect(displayState(r, "C")).toBe("checked");
  });

  it("toggling the same folder twice restores the rules (normalized)", () => {
    const start = R({ "": "include", X: "exclude" });
    for (const folder of ["A", "X", "X/Y", "B/C"]) {
      const back = toggle(toggle(start, folder), folder);
      expect(normalize(back)).toEqual(normalize(start));
    }
  });

  it("toggling an indeterminate folder clears descendant rules and checks it", () => {
    const r = R({ "": "include", A: "exclude", "A/B": "include", "A/C/D": "include" });
    expect(displayState(r, "A")).toBe("indeterminate");
    const t = toggle(r, "A");
    expect(displayState(t, "A")).toBe("checked");
    expect(Object.keys(t.rules).filter((k) => k.startsWith("A/"))).toEqual([]);
    // parent is include, so the redundant rule for A is dropped
    expect(t.rules).toEqual({ "": "include" });
  });

  it("toggle unchecks a checked folder and keeps siblings", () => {
    const t = toggle(R({ "": "include" }), "A");
    expect(t.rules).toEqual({ "": "include", A: "exclude" });
    expect(displayState(t, "A")).toBe("unchecked");
    expect(displayState(t, "A/B")).toBe("unchecked");
    expect(displayState(t, "")).toBe("indeterminate");
  });

  it("normalize removes rules equal to the inherited state", () => {
    const r = R({ "": "include", A: "include", "A/B": "exclude", "A/B/C": "exclude", D: "exclude", "D/E": "include" });
    expect(normalize(r).rules).toEqual({ "": "include", "A/B": "exclude", D: "exclude", "D/E": "include" });
  });

  it("renamePath moves the folder and its descendants but not prefix-similar siblings", () => {
    const r = R({ "": "include", A: "exclude", "A/B": "include", AB: "exclude" });
    const n = renamePath(r, "A", "X");
    expect(n.rules).toEqual({ "": "include", X: "exclude", "X/B": "include", AB: "exclude" });
  });

  it("removePath drops the folder and its descendants", () => {
    const r = R({ "": "include", A: "exclude", "A/B": "include", AB: "exclude" });
    expect(removePath(r, "A").rules).toEqual({ "": "include", AB: "exclude" });
  });

  it("new subfolders inherit the nearest rule", () => {
    const r = R({ "": "include", A: "exclude", "A/B": "include" });
    expect(effectiveState(r, "A/B/New")).toBe("include");
    expect(isFileInScope(r, "A/B/New/n.md")).toBe(true);
    expect(effectiveState(r, "A/Other/New")).toBe("exclude");
    expect(displayState(r, "A/B/New")).toBe("checked");
  });

  it("bulk operations", () => {
    expect(selectAll().rules).toEqual({ "": "include" });
    expect(selectNone().rules).toEqual({ "": "exclude" });
    const only = selectOnly("P/Q");
    expect(isFileInScope(only, "P/Q/a.md")).toBe(true);
    expect(isFileInScope(only, "P/a.md")).toBe(false);
    expect(isFileInScope(only, "root.md")).toBe(false);
    expect(displayState(only, "P")).toBe("indeterminate");
  });

  it("compileMatcher agrees with isFileInScope", () => {
    const r = R({ "": "include", A: "exclude", "A/B": "include" });
    const m = compileMatcher(r);
    for (const p of ["a.md", "A/x.md", "A/B/y.md", "A/B/C/z.md", "AB/w.md"]) expect(m(p)).toBe(isFileInScope(r, p));
  });
});
