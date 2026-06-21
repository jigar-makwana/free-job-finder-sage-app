import { describe, expect, it } from "vitest";
import { normalizeSourceUrl, normalizeUrl, parseUrlsFromText, safeLower } from "./text.js";

describe("normalizeUrl", () => {
  it("keeps http(s) URLs intact", () => {
    expect(normalizeUrl("https://example.com/jobs")).toBe("https://example.com/jobs");
  });

  it("prefixes bare domains with https", () => {
    expect(normalizeUrl("example.com")).toBe("https://example.com");
  });

  it("returns null for empty input", () => {
    expect(normalizeUrl("  ")).toBeNull();
    expect(normalizeUrl(undefined)).toBeNull();
  });
});

describe("normalizeSourceUrl", () => {
  it("strips the fragment", () => {
    expect(normalizeSourceUrl("https://example.com/jobs#apply")).toBe("https://example.com/jobs");
  });
});

describe("parseUrlsFromText", () => {
  it("extracts and dedupes URLs", () => {
    const text = "see https://a.com and https://a.com plus https://b.com)";
    expect(parseUrlsFromText(text)).toEqual(["https://a.com", "https://b.com"]);
  });
});

describe("safeLower", () => {
  it("trims and lowercases", () => {
    expect(safeLower("  Acme CORP ")).toBe("acme corp");
  });
});
