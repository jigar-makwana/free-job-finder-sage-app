import { describe, expect, it } from "vitest";
import { deriveRoleProfileFacts } from "./factProjection.js";

describe("deriveRoleProfileFacts", () => {
  it("derives role/skill/location facts and links them to the profile source", () => {
    const facts = deriveRoleProfileFacts({
      id: "profile_1",
      profileName: "Backend",
      targetRole: "Senior Backend Engineer",
      keywords: ["kubernetes", "aws", "  "],
      targetLocation: "Austin, TX",
      preferredStates: ["TX", "CA"]
    });

    const byCategory = (category: string) => facts.filter((fact) => fact.category === category);
    expect(byCategory("role_target")).toHaveLength(1);
    expect(byCategory("role_target")[0].value).toBe("Senior Backend Engineer");
    // blank keyword dropped -> 2 skills
    expect(byCategory("skill").map((fact) => fact.value)).toEqual(["kubernetes", "aws"]);
    // target_location + 2 states = 3 location facts
    expect(byCategory("location_preference")).toHaveLength(3);

    // every fact is structured app data linked to the role profile
    for (const fact of facts) {
      expect(fact.createdBy).toBe("system");
      expect(fact.sources?.[0]).toMatchObject({ sourceType: "role_profile", sourceId: "profile_1" });
    }
  });

  it("returns nothing meaningful for an empty profile", () => {
    const facts = deriveRoleProfileFacts({ id: "p", targetRole: "   ", keywords: [], preferredStates: [] });
    expect(facts).toHaveLength(0);
  });
});
