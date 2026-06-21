import { describe, expect, it } from "vitest";
import { resolveBaseUrl } from "./aiProviders.js";

describe("resolveBaseUrl", () => {
  it("uses fixed preset URLs", () => {
    expect(resolveBaseUrl("openai", "https://ignored.example.com")).toBe(
      "https://api.openai.com/v1"
    );
  });

  it("requires custom URLs to be public HTTPS endpoints", () => {
    expect(resolveBaseUrl("custom", "https://api.example.com/v1/")).toBe(
      "https://api.example.com/v1"
    );
    expect(() => resolveBaseUrl("custom", "")).toThrow(/required/);
    expect(() => resolveBaseUrl("custom", "http://api.example.com/v1")).toThrow(/https/);
    expect(() => resolveBaseUrl("custom", "https://localhost/v1")).toThrow(/public/);
    expect(() => resolveBaseUrl("custom", "https://127.0.0.1/v1")).toThrow(/public/);
    expect(() => resolveBaseUrl("custom", "https://[::1]/v1")).toThrow(/public/);
  });
});
