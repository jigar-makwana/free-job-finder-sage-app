import { beforeEach, describe, expect, it, vi } from "vitest";
import { query } from "../db/pool.js";
import { getAdminMetrics } from "./adminDashboard.js";

vi.mock("../config.js", () => ({
  config: {
    appServiceUrl: "http://app",
    aiGatewayUrl: "http://gateway",
    crawlerServiceUrl: "http://crawler"
  }
}));

vi.mock("../db/pool.js", () => ({
  query: vi.fn()
}));

const queryMock = vi.mocked(query);

function mockMetricsQueries({
  users = { total: "0", admins: "0", mfa_enabled: "0", disabled: "0" },
  active = "0",
  crawler = { runs: "0", jobs: "0", last_finished_at: null },
  listings24h = "0",
  smart = { runs: "0", reviewed: "0", approved: "0", rejected: "0", last_finished_at: null },
  listingStatuses = [] as Array<{ ai_status: string; count: string }>,
  profileFacts = { total: "0", active: "0", draft: "0" },
  semanticItems = "0"
} = {}) {
  queryMock
    .mockResolvedValueOnce({ rows: [users], rowCount: 1 } as never)
    .mockResolvedValueOnce({ rows: [{ count: active }], rowCount: 1 } as never)
    .mockResolvedValueOnce({ rows: [crawler], rowCount: 1 } as never)
    .mockResolvedValueOnce({ rows: [{ count: listings24h }], rowCount: 1 } as never)
    .mockResolvedValueOnce({ rows: [smart], rowCount: 1 } as never)
    .mockResolvedValueOnce({ rows: listingStatuses, rowCount: listingStatuses.length } as never)
    .mockResolvedValueOnce({ rows: [profileFacts], rowCount: 1 } as never)
    .mockResolvedValueOnce({ rows: [{ count: semanticItems }], rowCount: 1 } as never);
}

describe("getAdminMetrics", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns zeroed summaries for an empty database", async () => {
    mockMetricsQueries();

    await expect(getAdminMetrics()).resolves.toEqual({
      users: { total: 0, admins: 0, mfaEnabled: 0, disabled: 0, active: 0 },
      crawler: { runs24h: 0, jobsFound24h: 0, lastFinishedAt: null },
      smartSearch: {
        runs24h: 0,
        reviewed24h: 0,
        approved24h: 0,
        rejected24h: 0,
        lastFinishedAt: null
      },
      listings: { found24h: 0, pendingReview: 0, approved: 0, rejected: 0 },
      memory: { semanticItems: 0, profileFacts: 0, activeProfileFacts: 0, draftProfileFacts: 0 }
    });
  });

  it("maps populated operational counts", async () => {
    const crawlerFinished = new Date("2026-06-05T01:00:00.000Z");
    const smartFinished = new Date("2026-06-05T02:00:00.000Z");
    mockMetricsQueries({
      users: { total: "4", admins: "1", mfa_enabled: "2", disabled: "1" },
      active: "2",
      crawler: { runs: "3", jobs: "12", last_finished_at: crawlerFinished },
      listings24h: "9",
      smart: {
        runs: "2",
        reviewed: "8",
        approved: "5",
        rejected: "3",
        last_finished_at: smartFinished
      },
      listingStatuses: [
        { ai_status: "pending", count: "7" },
        { ai_status: "approved", count: "11" },
        { ai_status: "rejected", count: "4" }
      ],
      profileFacts: { total: "20", active: "14", draft: "6" },
      semanticItems: "10"
    });

    await expect(getAdminMetrics()).resolves.toMatchObject({
      users: { total: 4, admins: 1, mfaEnabled: 2, disabled: 1, active: 2 },
      crawler: { runs24h: 3, jobsFound24h: 12, lastFinishedAt: crawlerFinished },
      smartSearch: {
        runs24h: 2,
        reviewed24h: 8,
        approved24h: 5,
        rejected24h: 3,
        lastFinishedAt: smartFinished
      },
      listings: { found24h: 9, pendingReview: 7, approved: 11, rejected: 4 },
      memory: { semanticItems: 10, profileFacts: 20, activeProfileFacts: 14, draftProfileFacts: 6 }
    });
  });
});

