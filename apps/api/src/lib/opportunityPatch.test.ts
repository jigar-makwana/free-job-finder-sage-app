import { describe, expect, it } from "vitest";
import { patchNullableDate, patchNullableText, patchNullableUrl } from "./opportunityPatch.js";

describe("opportunity patch helpers", () => {
  it("keeps existing values when a field is omitted", () => {
    expect(patchNullableText(undefined, "remote")).toBe("remote");
    expect(patchNullableUrl(undefined, "https://example.com/job")).toBe("https://example.com/job");
    expect(patchNullableDate(undefined, "2026-06-01")).toBe("2026-06-01");
  });

  it("clears optional fields when an empty string is provided", () => {
    expect(patchNullableText(" ", "remote")).toBeNull();
    expect(patchNullableUrl("", "https://example.com/job")).toBeNull();
    expect(patchNullableDate("", "2026-06-01")).toBeNull();
  });

  it("normalizes provided replacement values", () => {
    expect(patchNullableText(" Remote ", null)).toBe("Remote");
    expect(patchNullableUrl("example.com/job", null)).toBe("https://example.com/job");
    expect(patchNullableDate(" 2026-06-15 ", null)).toBe("2026-06-15");
  });
});
