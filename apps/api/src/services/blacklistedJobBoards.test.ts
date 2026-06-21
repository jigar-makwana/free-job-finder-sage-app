import { describe, expect, it } from "vitest";
import { boardIdentity } from "./blacklistedJobBoards.js";

describe("boardIdentity", () => {
  it("uses a known provider name as the key", () => {
    expect(boardIdentity("adzuna", "adzuna:search", "https://www.adzuna.com/jobs/123")).toEqual({
      key: "adzuna",
      label: "Adzuna"
    });
    expect(boardIdentity("linkedin", "", "https://www.linkedin.com/jobs/view/1")).toEqual({
      key: "linkedin",
      label: "LinkedIn"
    });
  });

  it("resolves a <provider>:search pseudo-source", () => {
    expect(boardIdentity("", "greenhouse:search", "")).toEqual({ key: "greenhouse", label: "Greenhouse" });
  });

  it("falls back to the source host (www stripped, lowercased)", () => {
    expect(boardIdentity("generic", "https://WWW.ShadyJobs.com/list", "https://apply.shadyjobs.com/x")).toEqual({
      key: "shadyjobs.com",
      label: "shadyjobs.com"
    });
  });

  it("uses the apply url host when sourceUrl is a search pseudo with no known provider", () => {
    expect(boardIdentity("", "weirdboard:search", "https://weirdboard.io/jobs/9").key).toBe("weirdboard.io");
  });

  it("returns an empty key when nothing is resolvable", () => {
    expect(boardIdentity("", "", "")).toEqual({ key: "", label: "" });
  });

  it("derivation is stable for blacklist vs filter (same inputs -> same key)", () => {
    const a = boardIdentity("adzuna", "adzuna:search", "https://www.adzuna.com/jobs/1");
    const b = boardIdentity("adzuna", "adzuna:search", "https://www.adzuna.com/jobs/2");
    expect(a.key).toBe(b.key);
  });
});
