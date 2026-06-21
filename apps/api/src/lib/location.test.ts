import { describe, expect, it } from "vitest";
import { formatUsStateName, isUsOrRemoteLocation, normalizeUsStateName } from "./location.js";

describe("normalizeUsStateName", () => {
  it("normalizes valid state names to the canonical lowercase value", () => {
    expect(normalizeUsStateName("  New York  ")).toBe("new york");
    expect(normalizeUsStateName("District   of Columbia")).toBe("district of columbia");
  });

  it("drops unknown values", () => {
    expect(normalizeUsStateName("Ontario")).toBe("");
    expect(normalizeUsStateName("")).toBe("");
  });
});

describe("formatUsStateName", () => {
  it("returns a readable label for a normalized state name", () => {
    expect(formatUsStateName("new york")).toBe("New York");
    expect(formatUsStateName("puerto rico")).toBe("Puerto Rico");
  });
});

describe("isUsOrRemoteLocation", () => {
  it("keeps blank/unknown locations (don't over-exclude)", () => {
    expect(isUsOrRemoteLocation("")).toBe(true);
    expect(isUsOrRemoteLocation(null)).toBe(true);
    expect(isUsOrRemoteLocation(undefined)).toBe(true);
  });

  it("keeps remote", () => {
    expect(isUsOrRemoteLocation("Remote")).toBe(true);
    expect(isUsOrRemoteLocation("Remote - US")).toBe(true);
    expect(isUsOrRemoteLocation("Anywhere")).toBe(true);
    expect(isUsOrRemoteLocation("Work from home")).toBe(true);
  });

  it("keeps explicit US and US states", () => {
    expect(isUsOrRemoteLocation("United States")).toBe(true);
    expect(isUsOrRemoteLocation("USA")).toBe(true);
    expect(isUsOrRemoteLocation("Austin, TX")).toBe(true);
    expect(isUsOrRemoteLocation("New York, NY")).toBe(true);
    expect(isUsOrRemoteLocation("California")).toBe(true);
    expect(isUsOrRemoteLocation("San Francisco, CA, US")).toBe(true);
  });

  it("excludes clearly non-US countries", () => {
    expect(isUsOrRemoteLocation("London, United Kingdom")).toBe(false);
    expect(isUsOrRemoteLocation("Bangalore, India")).toBe(false);
    expect(isUsOrRemoteLocation("Toronto, Canada")).toBe(false);
    expect(isUsOrRemoteLocation("Berlin, Germany")).toBe(false);
  });

  it("treats 'remote' as keep even if a country is named (conservative)", () => {
    // remote is checked first, so 'Remote (UK)' is kept rather than dropped.
    expect(isUsOrRemoteLocation("Remote (UK)")).toBe(true);
  });

  it("keeps a bare city with no country signal (conservative)", () => {
    expect(isUsOrRemoteLocation("Springfield")).toBe(true);
    expect(isUsOrRemoteLocation("Hybrid")).toBe(true);
  });

  it("does not false-match common words as state abbreviations", () => {
    // "in"/"or" only count after a comma (City, ST), not as plain words.
    expect(isUsOrRemoteLocation("Pune, India")).toBe(false);
  });
});
