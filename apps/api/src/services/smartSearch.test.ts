import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  aiChatJson: vi.fn(),
  withFairAiSlot: vi.fn(async (_userId: string, run: () => Promise<unknown>) => run()),
  isUsOrRemoteLocation: vi.fn(),
  safeFetch: vi.fn(),
  crawlJobSourcesWithService: vi.fn(),
  saveListings: vi.fn(),
  getProfileById: vi.fn(),
  listProfiles: vi.fn()
}));

vi.mock("../db/pool.js", () => ({
  query: mocks.query
}));

vi.mock("../lib/ai.js", () => ({
  aiChatJson: mocks.aiChatJson,
  withFairAiSlot: mocks.withFairAiSlot
}));

vi.mock("../lib/location.js", () => ({
  isUsOrRemoteLocation: mocks.isUsOrRemoteLocation
}));

vi.mock("../lib/safeFetch.js", () => ({
  safeFetch: mocks.safeFetch
}));

vi.mock("./crawler.js", () => ({
  crawlJobSourcesWithService: mocks.crawlJobSourcesWithService
}));

vi.mock("./listings.js", () => ({
  saveListings: mocks.saveListings
}));

vi.mock("./roleProfiles.js", () => ({
  getProfileById: mocks.getProfileById,
  listProfiles: mocks.listProfiles
}));

import { expandSearchesWithAi, reviewPendingListingsForUser } from "./smartSearch.js";

const profile = {
  id: "profile_1",
  userId: "user_1",
  profileName: "Default",
  targetRole: "Platform Engineer",
  targetLocation: "Remote",
  keywords: ["kubernetes"],
  preferredStates: ["TX"],
  careerPages: [],
  jobBoards: [],
  jobBoardCredentials: {},
  updatedAt: new Date("2026-06-04T00:00:00.000Z")
};

describe("reviewPendingListingsForUser", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.listProfiles.mockResolvedValue([profile]);
    mocks.isUsOrRemoteLocation.mockReturnValue(true);
    mocks.safeFetch.mockResolvedValue({
      status: 200,
      ok: true,
      headers: new Headers(),
      text: async () => "<html><body>US remote platform engineer role</body></html>"
    });
  });

  it("returns no-profile when the user has no role profiles", async () => {
    mocks.listProfiles.mockResolvedValue([]);

    const result = await reviewPendingListingsForUser("user_1");

    expect(result).toEqual({ status: "no-profile", reviewed: 0, approved: 0, rejected: 0 });
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it("approves pending listings through the shared AI review path", async () => {
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes("FROM job_board_listings") && sql.includes("ai_status='pending'")) {
        return {
          rows: [
            {
              id: "listing_1",
              title: "Platform Engineer",
              url: "https://example.com/jobs/1",
              company: "Example",
              location: "Remote",
              source_url: "https://example.com/jobs"
            }
          ],
          rowCount: 1
        };
      }
      return { rows: [], rowCount: 1 };
    });
    mocks.aiChatJson.mockResolvedValue(
      JSON.stringify({
        keep: true,
        company: "Example",
        location: "Remote",
        state: "Remote",
        requiresCitizenship: false,
        requiresClearance: false,
        reason: "US remote match"
      })
    );

    const result = await reviewPendingListingsForUser("user_1");

    expect(result).toEqual({ status: "ok", reviewed: 1, approved: 1, rejected: 0 });
    expect(mocks.aiChatJson).toHaveBeenCalledTimes(1);
    expect(mocks.query).toHaveBeenCalledWith(
      expect.stringContaining("SET ai_status='approved'"),
      expect.arrayContaining(["listing_1", "user_1", "US remote match", "Remote", "Example"])
    );
  });

  it("injects the user's custom criteria into the AI review prompt as an extra gate", async () => {
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes("FROM job_board_listings") && sql.includes("ai_status='pending'")) {
        return {
          rows: [
            {
              id: "listing_1",
              title: "Platform Engineer",
              url: "https://example.com/jobs/1",
              company: "Example",
              location: "Remote",
              source_url: "https://example.com/jobs"
            }
          ],
          rowCount: 1
        };
      }
      return { rows: [], rowCount: 1 };
    });
    mocks.aiChatJson.mockResolvedValue(
      JSON.stringify({
        keep: true,
        company: "Example",
        location: "Remote",
        state: "Remote",
        requiresCitizenship: false,
        requiresClearance: false,
        reason: "US remote match"
      })
    );

    await reviewPendingListingsForUser("user_1", {
      profile,
      customCriteria: "HARD REJECT if the posting says no sponsorship."
    });

    const messages = mocks.aiChatJson.mock.calls[0][0] as Array<{ role: string; content: string }>;
    const system = messages.find((m) => m.role === "system")?.content ?? "";
    const user = messages.find((m) => m.role === "user")?.content ?? "";
    expect(system).toContain("USER CRITERIA");
    expect(user).toContain("HARD REJECT if the posting says no sponsorship.");
    expect(user).toContain('"userCriteria"');
  });

  it("stores the AI decision label and immigration score on approval", async () => {
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes("FROM job_board_listings") && sql.includes("ai_status='pending'")) {
        return {
          rows: [
            {
              id: "listing_1",
              title: "Senior DevOps Engineer",
              url: "https://example.com/jobs/1",
              company: "Example",
              location: "Remote",
              source_url: "https://example.com/jobs"
            }
          ],
          rowCount: 1
        };
      }
      return { rows: [], rowCount: 1 };
    });
    mocks.aiChatJson.mockResolvedValue(
      JSON.stringify({
        keep: true,
        company: "Example",
        location: "Remote",
        state: "Remote",
        requiresCitizenship: false,
        requiresClearance: false,
        decision: "APPLY_NOW",
        immigrationScore: 85,
        reason: "strong AWS/K8s fit"
      })
    );

    await reviewPendingListingsForUser("user_1", { profile });

    expect(mocks.query).toHaveBeenCalledWith(
      expect.stringContaining("ai_decision=$8"),
      expect.arrayContaining(["APPLY_NOW", 85])
    );
  });

  it("forces decision=REJECT and clamps a bad score when the listing is not kept", async () => {
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes("FROM job_board_listings") && sql.includes("ai_status='pending'")) {
        return {
          rows: [
            {
              id: "listing_1",
              title: "Account Executive",
              url: "https://example.com/jobs/1",
              company: "Example",
              location: "Remote",
              source_url: "https://example.com/jobs"
            }
          ],
          rowCount: 1
        };
      }
      return { rows: [], rowCount: 1 };
    });
    mocks.aiChatJson.mockResolvedValue(
      JSON.stringify({
        keep: false,
        company: "Example",
        location: "Remote",
        state: "Remote",
        requiresCitizenship: false,
        requiresClearance: false,
        decision: "APPLY_NOW",
        immigrationScore: 999,
        reason: "role mismatch"
      })
    );

    const result = await reviewPendingListingsForUser("user_1", { profile });

    expect(result.rejected).toBe(1);
    // decision is forced to REJECT (literal in the reject SQL) and the out-of-range score is clamped to 100.
    expect(mocks.query).toHaveBeenCalledWith(
      expect.stringContaining("ai_decision='REJECT'"),
      expect.arrayContaining([100])
    );
  });

  it("does NOT add the USER CRITERIA gate when the user has no criteria", async () => {
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes("FROM job_board_listings") && sql.includes("ai_status='pending'")) {
        return {
          rows: [
            {
              id: "listing_1",
              title: "Platform Engineer",
              url: "https://example.com/jobs/1",
              company: "Example",
              location: "Remote",
              source_url: "https://example.com/jobs"
            }
          ],
          rowCount: 1
        };
      }
      return { rows: [], rowCount: 1 };
    });
    mocks.aiChatJson.mockResolvedValue(
      JSON.stringify({ keep: true, company: "Example", location: "Remote", state: "Remote", requiresCitizenship: false, requiresClearance: false, reason: "ok" })
    );

    await reviewPendingListingsForUser("user_1", { profile, customCriteria: "" });

    const messages = mocks.aiChatJson.mock.calls[0][0] as Array<{ role: string; content: string }>;
    const system = messages.find((m) => m.role === "system")?.content ?? "";
    expect(system).not.toContain("USER CRITERIA");
  });
});

describe("expandSearchesWithAi", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("always includes clean broad profile searches before AI-expanded searches", async () => {
    mocks.aiChatJson.mockResolvedValue(
      JSON.stringify({
        searches: [{ query: "cloud platfrom engineer terrafrom", location: "Texas" }]
      })
    );

    const searches = await expandSearchesWithAi({
      ...profile,
      targetRole: "cloud platfrom engineer",
      targetLocation: "Texas",
      keywords: ["Terrafrom", "AWS", "EKS"]
    });

    expect(searches[0]).toEqual({ query: "cloud platform engineer", location: "Texas" });
    expect(searches.some((search) => search.query.includes("platfrom"))).toBe(false);
    expect(searches.some((search) => search.query.includes("terrafrom"))).toBe(false);
  });
});
