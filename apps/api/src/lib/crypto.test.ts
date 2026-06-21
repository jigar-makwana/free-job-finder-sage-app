import { describe, expect, it } from "vitest";
import { decryptString, encryptString } from "./crypto.js";

describe("encryptString / decryptString", () => {
  it("round-trips a value", () => {
    const secret = "hunter2";
    const encrypted = encryptString(secret);
    expect(encrypted).toMatch(/^v1:/);
    expect(encrypted).not.toContain(secret);
    expect(decryptString(encrypted)).toBe(secret);
  });

  it("returns empty string for empty input", () => {
    expect(encryptString("")).toBe("");
    expect(decryptString("")).toBe("");
  });

  it("returns empty string for tampered ciphertext", () => {
    const parts = encryptString("a-secret-value").split(":");
    // Flip the first character of the ciphertext segment so the GCM tag fails.
    const firstChar = parts[3][0] === "A" ? "B" : "A";
    parts[3] = firstChar + parts[3].slice(1);
    expect(decryptString(parts.join(":"))).toBe("");
  });

  it("returns empty string for malformed format", () => {
    expect(decryptString("v1:onlytwo")).toBe("");
  });

  it("passes through legacy plaintext (no v1 prefix)", () => {
    expect(decryptString("plain")).toBe("plain");
  });
});
