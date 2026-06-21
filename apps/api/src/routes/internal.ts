import { Router } from "express";
import { config } from "../config.js";
import { asyncHandler } from "../middleware/asyncHandler.js";
import { unauthorized } from "../lib/httpError.js";
import { timingSafeEqualStr } from "../lib/crypto.js";
import { runScheduledCrawl } from "../services/crawler.js";
import { pruneOldAppEvents } from "../services/adminDashboard.js";
import { purgeOldMatches, runPrefilterForAllUsers } from "../services/listingPrefilter.js";
import { listSmartSearchUsers, runSmartSearchForUser, tickSelfCheck } from "../services/smartSearch.js";

/** Internal endpoints authenticated by a shared cron token (mounted at /api/internal). */
export const internalRouter = Router();

function assertCronToken(req: { header(name: string): string | undefined }): void {
  const token = req.header("x-crawler-cron-token") || "";
  if (!token || !timingSafeEqualStr(token, config.crawlerCronToken)) {
    throw unauthorized("Unauthorized internal trigger");
  }
}

internalRouter.post(
  "/crawler/run",
  asyncHandler(async (req, res) => {
    assertCronToken(req);
    res.json(await runScheduledCrawl());
  })
);

// Integration self-check: run the real tick SQL (review select + pre-filter updates)
// against the live schema with a no-op scope. 200 = healthy; 503 = a column/CTE
// regression that would stall the tick. Run post-deploy via scripts/smoke-tick.mjs.
internalRouter.post(
  "/smart-search/selfcheck",
  asyncHandler(async (req, res) => {
    assertCronToken(req);
    const result = await tickSelfCheck();
    res.status(result.ok ? 200 : 503).json(result);
  })
);

// Dedicated Adzuna/LinkedIn pre-filter tick: reject no-employer + duplicate listings
// from low-quality sources before AI review ever sees them. Independent of the
// smart-search tick so it can grind 24/7. Cheap, deterministic SQL.
internalRouter.post(
  "/prefilter/tick",
  asyncHandler(async (req, res) => {
    assertCronToken(req);
    res.json(await runPrefilterForAllUsers());
  })
);

// Daily matched-jobs retention: delete approved matches older than the configured
// window (RETENTION_MATCHED_DAYS, default 14) by Found date, for all users. An optional
// {days} body overrides the window for an on-demand purge.
internalRouter.post(
  "/listings/purge-old-matches",
  asyncHandler(async (req, res) => {
    assertCronToken(req);
    const override = Number(req.body?.days);
    const days = Number.isFinite(override) && override > 0 ? Math.floor(override) : undefined;
    const removed = await purgeOldMatches(days);
    res.json({ removed, days: days ?? config.matchedRetentionDays });
  })
);

// Smart-search tick: crawl + AI-review EVERY user with a profile (not a single
// round-robin user). This is the fix for the decoupled crawl/review bug where a
// user could be never picked and their pending pool was never reviewed.
// Each user's run is independent and serialized so the GPU isn't overwhelmed. An
// optional {userId} body still targets one user (manual/on-demand runs + tests).
internalRouter.post(
  "/smart-search/tick",
  asyncHandler(async (req, res) => {
    assertCronToken(req);
    const requested = typeof req.body?.userId === "string" ? req.body.userId.trim() : "";
    if (requested) {
      res.json({ userId: requested, ...(await runSmartSearchForUser(requested)) });
      return;
    }

    const userIds = await listSmartSearchUsers();
    if (userIds.length === 0) {
      res.json({ status: "no-users" });
      return;
    }
    const results = [];
    for (const userId of userIds) {
      try {
        results.push({ userId, ...(await runSmartSearchForUser(userId)) });
      } catch (error) {
        results.push({ userId, status: "error", error: error instanceof Error ? error.message : "unknown" });
      }
    }
    const totals = results.reduce(
      (acc, r) => ({
        approved: acc.approved + ("approved" in r ? (r.approved as number) : 0),
        reviewed: acc.reviewed + ("reviewed" in r ? (r.reviewed as number) : 0)
      }),
      { approved: 0, reviewed: 0 }
    );
    // Opportunistic retention: keep app_events bounded (cheap; runs each tick).
    void pruneOldAppEvents(60).catch(() => {});
    res.json({ processedUsers: results.length, ...totals, results });
  })
);
