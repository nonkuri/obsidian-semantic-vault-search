import type { ChunkOutput } from "../indexing/Chunker";

/** Split a chunk's body in two at the middle code point, repeating its metadata on both halves. */
export function halveChunk(c: ChunkOutput): [ChunkOutput, ChunkOutput] {
  const chars = Array.from(c.text);
  if (chars.length < 2) throw new Error("Model input limit exceeded. Shorten the title, headings, tags or aliases.");
  const meta = c.embedText.slice(0, c.embedText.length - c.text.length);
  const left = chars.slice(0, Math.floor(chars.length / 2)).join("");
  const right = c.text.slice(left.length);
  const line = c.startLine + left.split("\n").length - 1;
  return [
    { ...c, text: left, embedText: meta + left, endLine: line - Number(left.endsWith("\n")) },
    { ...c, text: right, embedText: meta + right, startLine: line },
  ];
}

/** Keep all body text and repeat the metadata. Recount each half since tokenization
 * depends on context and token counts are not additive. */
export function fitChunks(chunks: ChunkOutput[], fits: (input: string) => boolean): ChunkOutput[] {
  const out: ChunkOutput[] = [];
  function visit(c: ChunkOutput): void {
    if (fits(c.embedText)) {
      out.push(c);
      return;
    }
    for (const half of halveChunk(c)) visit(half);
  }
  for (const c of chunks) visit(c);
  return out;
}
