import { describe, expect, it } from "vitest";
import { prefixesFor } from "../src/embedding/EmbeddingProvider";

describe("prefixesFor", () => {
  it("uses the Ruri v3 retrieval prefixes for ruri-v3 models", () => {
    expect(prefixesFor("sirasagi62/ruri-v3-30m-ONNX")).toEqual({ query: "検索クエリ: ", passage: "検索文書: " });
    expect(prefixesFor("cl-nagoya/ruri-v3-130m")).toEqual({ query: "検索クエリ: ", passage: "検索文書: " });
  });

  it("keeps the older Ruri prefixes for v1/v2 models", () => {
    expect(prefixesFor("cl-nagoya/ruri-small-v2")).toEqual({ query: "クエリ: ", passage: "文章: " });
  });

  it("uses e5 prefixes for multilingual-e5", () => {
    expect(prefixesFor("Xenova/multilingual-e5-small")).toEqual({ query: "query: ", passage: "passage: " });
  });

  it("uses no prefix for models without one", () => {
    expect(prefixesFor("bge-m3")).toEqual({ query: "", passage: "" });
  });
});
