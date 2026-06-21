import { describe, expect, it } from "vitest";
import { buildUserProfileFromFacts } from "./userProfile.js";
import type { ProfileFact } from "./profileFacts.js";

function fact(overrides: Partial<ProfileFact>): ProfileFact {
  return {
    id: "fact_1",
    category: "skill",
    factKey: "kubernetes",
    value: "Kubernetes",
    status: "active",
    confidence: 0.8,
    priority: 0,
    createdBy: "user",
    expiresAt: null,
    supersededBy: null,
    createdAt: new Date("2026-06-05T00:00:00.000Z"),
    updatedAt: new Date("2026-06-05T00:00:00.000Z"),
    sources: [],
    ...overrides
  };
}

describe("buildUserProfileFromFacts", () => {
  it("builds a readable summary from active facts", () => {
    const projection = buildUserProfileFromFacts([
      fact({ category: "role_target", factKey: "role", value: "Platform Engineer" }),
      fact({ category: "skill", factKey: "skill", value: "Kubernetes" })
    ]);

    expect(projection.summary).toContain("Role Targets: Platform Engineer");
    expect(projection.summary).toContain("Skills: Kubernetes");
    expect(projection.sections).toHaveLength(2);
    expect(projection.counts.active).toBe(2);
    expect(projection.counts.confirmed).toBe(2);
  });

  it("keeps draft facts visible but out of the active summary", () => {
    const projection = buildUserProfileFromFacts([
      fact({ category: "skill", value: "Kubernetes" }),
      fact({ id: "fact_2", category: "industry", value: "Healthcare", status: "draft", createdBy: "ai" })
    ]);

    expect(projection.summary).toBe("Skills: Kubernetes");
    expect(projection.sections.some((section) => section.category === "industry")).toBe(true);
    expect(projection.counts.draft).toBe(1);
    expect(projection.counts.inferred).toBe(1);
  });

  it("excludes facts past their expires_at from the projection", () => {
    const projection = buildUserProfileFromFacts([
      fact({ category: "skill", value: "Kubernetes" }),
      fact({
        id: "fact_expired",
        category: "constraint",
        factKey: "visa",
        value: "Needs sponsorship",
        expiresAt: new Date("2020-01-01T00:00:00.000Z")
      })
    ]);

    expect(projection.summary).toBe("Skills: Kubernetes");
    expect(projection.sections.some((section) => section.category === "constraint")).toBe(false);
    expect(projection.counts.expired).toBe(1);
    expect(projection.counts.active).toBe(1);
  });

  it("flags 2+ active facts in a single-intent category as needs-review", () => {
    const projection = buildUserProfileFromFacts([
      fact({ id: "r1", category: "role_target", factKey: "role", value: "Engineering Manager" }),
      fact({ id: "r2", category: "role_target", factKey: "target_role", value: "Staff Engineer (IC)" }),
      fact({ id: "s1", category: "skill", factKey: "k8s", value: "Kubernetes" })
    ]);

    const roleSection = projection.sections.find((s) => s.category === "role_target");
    expect(roleSection?.facts.every((f) => f.needsReview)).toBe(true);
    expect(projection.counts.needsReview).toBe(2);
    // a single active skill is not flagged
    const skillSection = projection.sections.find((s) => s.category === "skill");
    expect(skillSection?.facts[0].needsReview).toBe(false);
  });

  it("does not flag a single active role target", () => {
    const projection = buildUserProfileFromFacts([
      fact({ category: "role_target", factKey: "role", value: "Engineering Manager" })
    ]);
    expect(projection.counts.needsReview).toBe(0);
    expect(projection.sections[0].facts[0].needsReview).toBe(false);
  });

  it("collapses duplicate same-key facts to the highest-precedence one", () => {
    const projection = buildUserProfileFromFacts([
      fact({ id: "low", factKey: "kubernetes", value: "K8s (ai draft)", status: "draft", createdBy: "ai" }),
      fact({ id: "high", factKey: "kubernetes", value: "Kubernetes (user)", status: "active", createdBy: "user" })
    ]);

    const skillSection = projection.sections.find((section) => section.category === "skill");
    expect(skillSection?.facts).toHaveLength(1);
    expect(skillSection?.facts[0].text).toBe("Kubernetes (user)");
  });
});
