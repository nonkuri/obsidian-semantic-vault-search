// Obsidian plugins use window timers (popout-window safe). Tests run in Node, where the
// global object stands in for `window`; fake timers patch it as well.
const g = globalThis as unknown as { window?: unknown };
g.window ??= globalThis;
