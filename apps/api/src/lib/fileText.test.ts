import { describe, expect, it } from "vitest";
import { extractText } from "./fileText.js";

describe("extractText", () => {
  it("decodes plain text files", async () => {
    const text = await extractText("notes.txt", Buffer.from("careers at http://acme.com/jobs"));
    expect(text).toContain("http://acme.com/jobs");
  });

  it("re-serializes JSON so nested URLs are scannable", async () => {
    const text = await extractText("data.json", Buffer.from('{"site":"http://x.com/careers"}'));
    expect(text).toBe('{"site":"http://x.com/careers"}');
  });

  it("falls back to raw text for invalid JSON", async () => {
    const text = await extractText("data.json", Buffer.from("not json http://x.com"));
    expect(text).toContain("http://x.com");
  });

  it("treats csv as text", async () => {
    const text = await extractText("s.csv", Buffer.from("company,url\nAcme,http://acme.com"));
    expect(text).toContain("http://acme.com");
  });
});
