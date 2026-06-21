import { describe, expect, it } from "vitest";
import { decideRoute, isSensitive, wantsDeepReasoning } from "./router.js";

const opts = (cloudAvailable: boolean) => ({ cloudAvailable, charThreshold: 4000 });

describe("decideRoute", () => {
  it("stays local when cloud is disabled", () => {
    expect(decideRoute("anything", opts(false))).toEqual({
      route: "local",
      reason: "cloud_fallback_disabled"
    });
  });

  it("keeps sensitive prompts local even when cloud is enabled", () => {
    const decision = decideRoute("here is my password: hunter2", opts(true));
    expect(decision.route).toBe("local");
    expect(decision.reason).toBe("sensitive_content_stays_local");
  });

  it("routes explicit deep-reasoning requests to cloud", () => {
    expect(decideRoute("Please think step by step about this", opts(true)).route).toBe("cloud");
  });

  it("keeps an explicitly selected local model on the local route", () => {
    expect(decideRoute("x".repeat(5000), { ...opts(true), forceLocal: true })).toEqual({
      route: "local",
      reason: "user_selected_local_model"
    });
  });

  it("routes long prompts to cloud", () => {
    expect(decideRoute("x".repeat(5000), opts(true)).route).toBe("cloud");
  });

  it("defaults short, non-sensitive prompts to local", () => {
    expect(decideRoute("What should I do next?", opts(true))).toEqual({
      route: "local",
      reason: "local_first_default"
    });
  });
});

describe("isSensitive", () => {
  it("flags secrets and credentials", () => {
    expect(isSensitive("my api_key is abc")).toBe(true);
    expect(isSensitive("-----BEGIN PRIVATE KEY-----")).toBe(true);
    expect(isSensitive("what's the weather")).toBe(false);
  });
});

describe("wantsDeepReasoning", () => {
  it("detects explicit reasoning requests", () => {
    expect(wantsDeepReasoning("think harder please")).toBe(true);
    expect(wantsDeepReasoning("[cloud] do this")).toBe(true);
    expect(wantsDeepReasoning("summarize this")).toBe(false);
  });
});
