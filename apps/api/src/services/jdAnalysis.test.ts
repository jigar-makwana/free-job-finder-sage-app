import { describe, expect, it } from "vitest";
import { JD_CHARS, clampScore, jdAnalysisInputMetadata, strList, suggestedFactList } from "./jdAnalysis.js";

describe("suggestedFactList", () => {
  it("keeps only well-formed facts with a valid category, trims/caps values, skips junk", () => {
    const out = suggestedFactList([
      { category: "skill", value: "  Kubernetes  " },
      { category: "role_target", value: "Platform Engineer" },
      { category: "not_a_category", value: "dropped" }, // invalid category
      { category: "skill", value: "" }, // empty value
      { category: "skill" }, // missing value
      "string-not-object",
      null,
      { category: "skill", value: "x".repeat(500) } // value capped to 200
    ]);

    expect(out).toEqual([
      { category: "skill", value: "Kubernetes" },
      { category: "role_target", value: "Platform Engineer" },
      { category: "skill", value: "x".repeat(200) }
    ]);
  });

  it("caps to 8 items and returns [] for non-arrays", () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ category: "skill", value: `s${i}` }));
    expect(suggestedFactList(many)).toHaveLength(8);
    expect(suggestedFactList("nope")).toEqual([]);
    expect(suggestedFactList(undefined)).toEqual([]);
  });
});

describe("clampScore", () => {
  it("clamps to 0-100 and rounds; non-numbers -> 0", () => {
    expect(clampScore(72.6)).toBe(73);
    expect(clampScore(150)).toBe(100);
    expect(clampScore(-5)).toBe(0);
    expect(clampScore("88")).toBe(88);
    expect(clampScore("abc")).toBe(0);
    expect(clampScore(undefined)).toBe(0);
  });
});

describe("strList", () => {
  it("filters non-strings, trims, drops empties, caps to 8", () => {
    expect(strList(["  a ", "", "b", 3, null, "c"])).toEqual(["a", "b", "c"]);
    expect(strList(Array.from({ length: 12 }, (_, i) => `x${i}`))).toHaveLength(8);
    expect(strList("not-an-array")).toEqual([]);
  });
});

describe("jdAnalysisInputMetadata", () => {
  it("returns visible truncation metadata when the JD exceeds the model input cap", () => {
    const metadata = jdAnalysisInputMetadata("x".repeat(JD_CHARS + 1));
    expect(metadata).toMatchObject({
      inputChars: JD_CHARS + 1,
      analyzedChars: JD_CHARS,
      truncated: true,
      truncatedAt: JD_CHARS
    });
    expect(metadata.notice).toContain(String(JD_CHARS));
  });

  it("marks shorter JDs as untruncated", () => {
    expect(jdAnalysisInputMetadata("short jd")).toEqual({
      inputChars: 8,
      analyzedChars: 8,
      truncated: false,
      truncatedAt: null
    });
  });
});
