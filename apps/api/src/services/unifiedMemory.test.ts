import { describe, expect, it } from "vitest";
import { combineContext, formatMemoryHits, shapeUnifiedMemoryContext } from "./unifiedMemory.js";
import type { ScoredMemory } from "./memory.js";
import type { UserProfileProjection, UserProfileSection } from "./userProfile.js";

const hit = (content: string, score: number, type = "semantic"): ScoredMemory =>
  ({ type, content, score }) as unknown as ScoredMemory;

function section(category: UserProfileSection["category"], title: string, facts: Array<{ text: string; status?: "active" | "draft" }>): UserProfileSection {
  return {
    category,
    title,
    facts: facts.map((fact, index) => ({
      id: `${category}_${index}`,
      key: `${category}_${index}`,
      text: fact.text,
      status: fact.status ?? "active",
      confirmed: (fact.status ?? "active") === "active",
      confidence: 0.8,
      sourceCount: 1,
      sourceTypes: ["manual"],
      updatedAt: new Date("2026-06-05T00:00:00.000Z")
    }))
  };
}

const projection: UserProfileProjection = {
  summary: "",
  sections: [
    section("role_target", "Role Targets", [{ text: "Platform Engineer" }]),
    section("skill", "Skills", [{ text: "Kubernetes" }, { text: "AWS" }]),
    section("deal_breaker", "Deal Breakers", [{ text: "No on-call" }]),
    section("resume_evidence", "Resume Evidence", [{ text: "Led migration" }]),
    section("industry", "Industries", [{ text: "Healthcare", status: "draft" }])
  ],
  counts: {
    total: 6,
    active: 5,
    draft: 1,
    rejected: 0,
    superseded: 0,
    expired: 0,
    confirmed: 5,
    inferred: 1
  },
  lastUpdatedAt: new Date("2026-06-05T00:00:00.000Z")
};

describe("shapeUnifiedMemoryContext", () => {
  it("includes smart_search categories (incl. deal-breakers) and active facts only", () => {
    const { profileSummary, factCount } = shapeUnifiedMemoryContext(projection, "smart_search");
    expect(profileSummary).toContain("Role Targets: Platform Engineer");
    expect(profileSummary).toContain("Skills: Kubernetes, AWS");
    expect(profileSummary).toContain("Deal Breakers: No on-call");
    // resume_evidence is not a smart_search category; draft industry is excluded.
    expect(profileSummary).not.toContain("Resume Evidence");
    expect(profileSummary).not.toContain("Healthcare");
    expect(factCount).toBe(4);
  });

  it("excludes deal-breakers / resume_evidence from cover_letter shaping but keeps them for resume_review", () => {
    expect(shapeUnifiedMemoryContext(projection, "cover_letter").profileSummary).not.toContain("Deal Breakers");
    expect(shapeUnifiedMemoryContext(projection, "resume_review").profileSummary).toContain("Resume Evidence: Led migration");
  });

  it("truncates to the char budget", () => {
    const { profileSummary } = shapeUnifiedMemoryContext(projection, "chat", 20);
    expect(profileSummary.length).toBeLessThanOrEqual(24); // 20 + the "\n..." marker
    expect(profileSummary.endsWith("...")).toBe(true);
  });
});

describe("formatMemoryHits", () => {
  it("formats numbered hits with type + score", () => {
    expect(formatMemoryHits([hit("prefers remote", 0.91), hit("targets fintech", 0.8)])).toBe(
      "1. (semantic, score=0.91) prefers remote\n2. (semantic, score=0.80) targets fintech"
    );
  });

  it("returns empty for no hits", () => {
    expect(formatMemoryHits([])).toBe("");
  });
});

describe("combineContext", () => {
  it("joins profile + memory blocks, dropping empties", () => {
    expect(combineContext("Skills: Rust", "1. likes remote")).toBe(
      "Skills: Rust\n\nRelevant memory:\n1. likes remote"
    );
    expect(combineContext("Skills: Rust", "")).toBe("Skills: Rust");
    expect(combineContext("", "1. likes remote")).toBe("Relevant memory:\n1. likes remote");
  });
});
