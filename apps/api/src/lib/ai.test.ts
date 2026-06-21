import { describe, expect, it } from "vitest";
import { toVectorLiteral } from "./ai.js";

describe("toVectorLiteral", () => {
  it("formats a numeric array as a pgvector literal", () => {
    expect(toVectorLiteral([0.1, 0.2, -0.3])).toBe("[0.1,0.2,-0.3]");
  });

  it("handles a single-element vector", () => {
    expect(toVectorLiteral([1])).toBe("[1]");
  });
});
