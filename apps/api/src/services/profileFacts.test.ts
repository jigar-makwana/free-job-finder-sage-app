import { describe, expect, it } from "vitest";
import { HttpError } from "../lib/httpError.js";
import {
  assertProfileFactSafe,
  compareProfileFactPrecedence,
  normalizeFactKey,
  profileFactPrecedenceScore,
  type ProfileFact
} from "./profileFacts.js";

function fact(overrides: Partial<ProfileFact>): ProfileFact {
  return {
    id: "fact_1",
    category: "skill",
    factKey: "kubernetes",
    value: "Kubernetes",
    status: "active",
    confidence: 0.8,
    priority: 0,
    createdBy: "ai",
    expiresAt: null,
    supersededBy: null,
    createdAt: new Date("2026-06-05T00:00:00.000Z"),
    updatedAt: new Date("2026-06-05T00:00:00.000Z"),
    sources: [],
    ...overrides
  };
}

describe("profile fact ledger helpers", () => {
  it("normalizes fact keys into stable identifiers", () => {
    expect(normalizeFactKey("skill", "Cloud Architecture / AWS!")).toBe("cloud_architecture_aws");
  });

  it("rejects sensitive profile facts", () => {
    expect(() => assertProfileFactSafe({ note: "my password is hunter2" })).toThrow(HttpError);
  });

  it("ranks user-confirmed facts above AI facts", () => {
    const userFact = fact({
      createdBy: "user",
      sources: [{ id: "src_1", factId: "fact_1", sourceType: "manual", sourceId: null, sourceLabel: null, evidenceExcerpt: null, createdAt: new Date() }]
    });
    const aiFact = fact({
      id: "fact_2",
      confidence: 1,
      sources: [{ id: "src_2", factId: "fact_2", sourceType: "chat_memory", sourceId: null, sourceLabel: null, evidenceExcerpt: null, createdAt: new Date() }]
    });

    expect(profileFactPrecedenceScore(userFact)).toBeGreaterThan(profileFactPrecedenceScore(aiFact));
  });

  it("sorts active facts ahead of draft facts", () => {
    const activeFact = fact({ id: "fact_1", status: "active" });
    const draftFact = fact({ id: "fact_2", status: "draft", confidence: 1, updatedAt: new Date("2026-06-06T00:00:00.000Z") });

    expect([draftFact, activeFact].sort(compareProfileFactPrecedence)[0].id).toBe("fact_1");
  });
});
