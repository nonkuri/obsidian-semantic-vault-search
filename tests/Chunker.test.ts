import { fitChunks } from "../src/embedding/inputLimit";
import { clampChunkSizes, migrateSettings } from "../src/settings/settings";
import { describe, expect, it } from "vitest";
import { chunkMarkdown, cpCount, DEFAULT_CHUNKER_PARAMS, parseFrontMatter, type ChunkerParams } from "../src/indexing/Chunker";

const P = (o: Partial<ChunkerParams> = {}): ChunkerParams => ({ ...DEFAULT_CHUNKER_PARAMS, ...o });
const run = (content: string, o: Partial<ChunkerParams> = {}, title = "Note") => chunkMarkdown({ path: "Note.md", content, title }, P(o));

describe("Chunker", () => {
  it("splits on headings with correct headingPath", () => {
    const md = [
      "intro paragraph that is long enough to stand alone",
      "# 設計",
      "設計の概要について説明する段落です。十分な長さがあります。",
      "## データモデル",
      "データモデルの詳細について説明する段落です。十分な長さ。",
      "### Index",
      "index section body text that is long enough",
      "## API",
      "API section body text that is long enough here",
      "# Other",
      "another top level section body text, long enough",
    ].join("\n");
    const chunks = run(md);
    expect(chunks.map((c) => c.headingPath)).toEqual([
      [],
      ["設計"],
      ["設計", "データモデル"],
      ["設計", "データモデル", "Index"],
      ["設計", "API"],
      ["Other"],
    ]);
  });

  it("does not treat # inside code blocks as headings", () => {
    const md = [
      "# Real",
      "some text before the code block",
      "```bash",
      "# not a heading",
      "echo hi",
      "```",
      "~~~",
      "## also not a heading",
      "~~~",
      "after code",
    ].join("\n");
    const chunks = run(md);
    expect(chunks).toHaveLength(1);
    expect(chunks[0].headingPath).toEqual(["Real"]);
    expect(chunks[0].text).toContain("# not a heading");
  });

  it("splits long sections into chunks ≤ maxChars with overlap", () => {
    const paras = Array.from({ length: 12 }, (_, i) => `Paragraph ${i} ` + "lorem ipsum dolor sit amet ".repeat(8));
    const md = "# Long\n" + paras.join("\n\n");
    const maxChars = 300;
    const overlapChars = 50;
    const chunks = run(md, { maxChars, overlapChars });
    expect(chunks.length).toBeGreaterThan(3);
    for (const c of chunks) expect(cpCount(c.text)).toBeLessThanOrEqual(maxChars);
    for (let i = 1; i < chunks.length; i++) {
      const prevTail = chunks[i - 1].text.slice(-20);
      expect(chunks[i].text).toContain(prevTail.trim());
    }
    // all paragraphs are covered
    for (let i = 0; i < 12; i++) expect(chunks.some((c) => c.text.includes(`Paragraph ${i} `))).toBe(true);
  });

  it("splits Japanese text at sentence boundaries (。)", () => {
    const sentence = "これは日本語の文章で、意味検索のテストに使うためのものです。";
    const md = sentence.repeat(20); // one long paragraph, no blank lines
    const chunks = run(md, { maxChars: 120, overlapChars: 0 });
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(cpCount(c.text)).toBeLessThanOrEqual(120);
      expect(c.text.endsWith("。")).toBe(true);
    }
  });

  it("merges chunks shorter than minChars", () => {
    const md = ["# A", "short", "# B", "this section has quite a lot more text than twenty characters"].join("\n");
    const chunks = run(md, { minChars: 20 });
    expect(chunks).toHaveLength(1);
    expect(chunks[0].text).toContain("short");
    expect(chunks[0].text).toContain("this section");
    // the leading short chunk merges into the next one
    const md2 = ["# A", "this first section has plenty of text in it", "# B", "tiny"].join("\n");
    const c2 = run(md2, { minChars: 20 });
    expect(c2).toHaveLength(1);
    expect(c2[0].headingPath).toEqual(["A"]);
    expect(c2[0].text.endsWith("tiny")).toBe(true);
  });

  it("puts front matter tags/aliases in embedText only", () => {
    const md = ["---", "tags: [project, '#idea']", "aliases:", "  - 別名", "  - Alias Two", "created: 2026-01-01", "---", "Body text of the note that is long enough."].join("\n");
    const chunks = run(md, {}, "タイトル");
    expect(chunks).toHaveLength(1);
    expect(chunks[0].text).toBe("Body text of the note that is long enough.");
    expect(chunks[0].embedText).toBe("タイトル\ntags: project, idea\naliases: 別名, Alias Two\nBody text of the note that is long enough.");
    expect(chunks[0].text).not.toContain("tags");
    const noFm = run(md, { includeFrontmatter: false, includeTitle: false });
    expect(noFm[0].embedText).toBe("Body text of the note that is long enough.");
  });

  it("parses block and inline front matter lists", () => {
    expect(parseFrontMatter(["---", "tags: a, b", "---"]).tags).toEqual(["a", "b"]);
    expect(parseFrontMatter(["---", "tags:", "- x", "- '#y'", "title: t", "---"]).tags).toEqual(["x", "y"]);
    expect(parseFrontMatter(["no", "front matter"]).lineCount).toBe(0);
  });

  it("reports line numbers of the original file (front matter included)", () => {
    const lines = ["---", "tags: t", "---", "", "# H1", "first section text long enough", "", "## H2", "second section text long enough", "more text"];
    const md = lines.join("\n");
    const chunks = run(md);
    expect(chunks).toHaveLength(2);
    expect([chunks[0].startLine, chunks[0].endLine]).toEqual([4, 5]);
    expect([chunks[1].startLine, chunks[1].endLine]).toEqual([7, 9]);
    for (const c of chunks) expect(lines.slice(c.startLine, c.endLine + 1).join("\n")).toBe(c.text);
  });

  it("line numbers match for split sections too", () => {
    const body = Array.from({ length: 30 }, (_, i) => `line ${i} ` + "word ".repeat(10));
    const lines = ["# T", ...body];
    const chunks = run(lines.join("\n"), { maxChars: 200, overlapChars: 30 });
    expect(chunks.length).toBeGreaterThan(2);
    for (const c of chunks) {
      const span = lines.slice(c.startLine, c.endLine + 1).join("\n");
      expect(span).toContain(c.text.trim().split("\n").slice(-1)[0]);
      expect(span.includes(c.text)).toBe(true);
    }
  });

  it("counts emoji / surrogate pairs as single characters", () => {
    expect(cpCount("😀😀😀")).toBe(3);
    expect(cpCount("𠮷野家")).toBe(3);
    const md = "😀".repeat(250);
    const chunks = run(md, { maxChars: 100, overlapChars: 10 });
    for (const c of chunks) {
      expect(cpCount(c.text)).toBeLessThanOrEqual(100);
      expect(c.text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/); // no broken surrogate
      expect(c.text).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    }
    expect(chunks.reduce((n, c) => n + cpCount(c.text), 0)).toBeGreaterThanOrEqual(250);
  });

  it("creates a title-only chunk for an empty note", () => {
    const chunks = run("---\ntags: x\n---\n\n   \n", {}, "Empty Note");
    expect(chunks).toHaveLength(1);
    expect(chunks[0].text).toBe("");
    expect(chunks[0].embedText).toBe("Empty Note\ntags: x");
    expect(run("", {}, "E")[0].embedText).toBe("E");
  });

  it("handles CRLF line endings", () => {
    const chunks = run("# A\r\nbody text that is long enough\r\n# B\r\nanother body that is long enough");
    expect(chunks.map((c) => c.text)).toEqual(["# A\nbody text that is long enough", "# B\nanother body that is long enough"]);
  });
});

it("caps short-section merges including leading chunks, gaps and astral characters", () => {
  const md = "😀".repeat(800) + "\n" + Array.from({ length: 1000 }, (_, i) => "# " + i + "\nx").join("\n");
  const chunks = run(md);
  expect(chunks.every((c) => cpCount(c.text) <= 800)).toBe(true);
  expect(chunks.map((c) => c.text).join("\n")).toBe(md);
  expect(run("intro\n# " + "B".repeat(798))).toHaveLength(2);
});

it("respects disabled titles on empty and metadata-only notes", () => {
  expect(run("", { includeTitle: false })).toEqual([]);
  expect(run("---\ntags: test\n---", { includeTitle: false })[0].embedText).toBe("tags: test");
});

it("normalizes inconsistent saved limits", () => {
  expect(migrateSettings({ chunker: { maxChars: 101, minChars: 500, overlapChars: 99 } }).chunker)
    .toMatchObject({ maxChars: 101, minChars: 101, overlapChars: 50 });
});

it("clamps chunk sizes typed in the settings to integers within their limits", () => {
  const c = { maxChars: 50.6, overlapChars: 999, minChars: -3 };
  clampChunkSizes(c);
  expect(c).toEqual({ maxChars: 100, overlapChars: 50, minChars: 0 });
  const d = { maxChars: 1000.4, overlapChars: 99.5, minChars: 1000.6 };
  clampChunkSizes(d);
  expect(d).toEqual({ maxChars: 1000, overlapChars: 100, minChars: 1000 });
});

it("refits complete inputs without losing metadata, body, Unicode or line numbers", () => {
  const chunks = run("---\ntags: a\n---\n😀あ\n日本語");
  const fits = (s: string) => cpCount("prefix:" + s) <= 23;
  const parts = fitChunks(chunks, fits);
  expect(parts.map((c) => [c.text, c.startLine, c.endLine])).toEqual([["😀あ\n", 3, 3], ["日本語", 4, 4]]);
  expect(parts.every((c) => fits(c.embedText) && c.embedText.startsWith("Note\ntags: a\n"))).toBe(true);
  expect(() => fitChunks(chunks, () => false)).toThrow(/limit/);
});
