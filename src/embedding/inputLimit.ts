import type { ChunkOutput } from "../indexing/Chunker";

/** Keep all body text and repeat the metadata. Recount each half since tokenization
 * depends on context and token counts are not additive. */
export function fitChunks(chunks: ChunkOutput[], fits: (input: string) => boolean): ChunkOutput[] {
  const out: ChunkOutput[] = [];
  function visit(c: ChunkOutput): void {
    if (fits(c.embedText)) {
      out.push(c);
      return;
    }
    const chars = Array.from(c.text);
    if (chars.length < 2) throw new Error("Model input limit exceeded. Shorten the title, headings, tags or aliases.");
    const meta = c.embedText.slice(0, c.embedText.length - c.text.length);
    const left = chars.slice(0, Math.floor(chars.length / 2)).join("");
    const right = c.text.slice(left.length);
    const line = c.startLine + left.split("\n").length - 1;
    visit({ ...c, text: left, embedText: meta + left, endLine: line - Number(left.endsWith("\n")) });
    visit({ ...c, text: right, embedText: meta + right, startLine: line });
  }
  for (const c of chunks) visit(c);
  return out;
}
