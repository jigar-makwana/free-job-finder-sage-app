import { query } from "../db/pool.js";
import { generateId } from "../lib/ids.js";
import type { CrawlStatus, CrawlTrigger } from "../types.js";
import { recordAppEventSafe, type AppEventLevel } from "./appEvents.js";

export type RunRecord = {
  userId?: string | null;
  trigger: CrawlTrigger;
  status: CrawlStatus;
  totalSources: number;
  successfulSources: number;
  failedSources: number;
  totalJobs: number;
  startedAt: Date;
  finishedAt: Date;
  durationMs: number;
  error?: string;
};

function crawlerLevel(status: CrawlStatus): AppEventLevel {
  if (status === "failed") return "error";
  if (status === "partial" || status === "skipped") return "warn";
  return "info";
}

export async function recordRun(run: RunRecord): Promise<void> {
  await query(
    `INSERT INTO crawler_runs (
       id, user_id, trigger, status, total_sources, successful_sources, failed_sources,
       total_jobs, started_at, finished_at, duration_ms, error
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [
      generateId("run"),
      run.userId ?? null,
      run.trigger,
      run.status,
      run.totalSources,
      run.successfulSources,
      run.failedSources,
      run.totalJobs,
      run.startedAt,
      run.finishedAt,
      run.durationMs,
      run.error ?? null
    ]
  );
  void recordAppEventSafe({
    userId: run.userId ?? null,
    service: "crawler",
    level: crawlerLevel(run.status),
    event: "crawler.run.recorded",
    message: `Crawler ${run.status}: ${run.totalJobs} jobs from ${run.successfulSources}/${run.totalSources} sources`,
    metadata: {
      trigger: run.trigger,
      status: run.status,
      totalSources: run.totalSources,
      successfulSources: run.successfulSources,
      failedSources: run.failedSources,
      totalJobs: run.totalJobs,
      durationMs: run.durationMs,
      error: run.error
    }
  });
}

export async function crawlerHealth(userId: string) {
  const past24h = new Date(Date.now() - 24 * 60 * 60 * 1000);

  const [lastRun, runs24h, recentRuns, sourcesCount, listingsCount, newJobs24h] = await Promise.all([
    query("SELECT * FROM crawler_runs WHERE user_id = $1 ORDER BY finished_at DESC LIMIT 1", [userId]),
    query("SELECT * FROM crawler_runs WHERE user_id = $1 AND finished_at >= $2", [userId, past24h]),
    query("SELECT * FROM crawler_runs WHERE user_id = $1 ORDER BY finished_at DESC LIMIT 20", [userId]),
    query<{ count: string }>("SELECT COUNT(*)::int AS count FROM job_sources WHERE user_id = $1", [
      userId
    ]),
    query<{ count: string }>(
      "SELECT COUNT(*)::int AS count FROM job_board_listings WHERE user_id = $1",
      [userId]
    ),
    query<{ count: string }>(
      "SELECT COUNT(*)::int AS count FROM job_board_listings WHERE user_id = $1 AND crawled_at >= $2",
      [userId, past24h]
    )
  ]);

  const runsLast24h = runs24h.rows;
  const successfulRunsLast24h = runsLast24h.filter(
    (r) => r.status === "success" || r.status === "partial"
  ).length;
  const averageDurationMs =
    runsLast24h.length > 0
      ? Math.round(runsLast24h.reduce((sum, r) => sum + (r.duration_ms || 0), 0) / runsLast24h.length)
      : 0;
  const last = lastRun.rows[0];
  const minutesSinceLastRun = last
    ? Math.floor((Date.now() - new Date(last.finished_at).getTime()) / 60000)
    : null;

  return {
    summary: {
      sourcesCount: Number(sourcesCount.rows[0]?.count ?? 0),
      listingsCount: Number(listingsCount.rows[0]?.count ?? 0),
      newJobsLast24h: Number(newJobs24h.rows[0]?.count ?? 0),
      lastRunAt: last?.finished_at ?? null,
      lastRunStatus: last?.status ?? null,
      lastRunJobs: last?.total_jobs ?? 0,
      lastRunSources: last?.total_sources ?? 0,
      runsLast24h: runsLast24h.length,
      successfulRunsLast24h,
      successRateLast24h:
        runsLast24h.length > 0 ? Math.round((successfulRunsLast24h / runsLast24h.length) * 100) : 0,
      averageDurationMs,
      minutesSinceLastRun
    },
    runs: recentRuns.rows.map((r) => ({
      id: r.id,
      trigger: r.trigger,
      status: r.status,
      totalSources: r.total_sources,
      successfulSources: r.successful_sources,
      failedSources: r.failed_sources,
      totalJobs: r.total_jobs,
      startedAt: r.started_at,
      finishedAt: r.finished_at,
      durationMs: r.duration_ms,
      error: r.error || ""
    }))
  };
}

export async function crawlerSessionProgress(userId: string, since: Date) {
  const now = new Date();

  const [crawlerRuns, listingsFound, aiRuns, matchingJobs] = await Promise.all([
    query<{ runs_count: string; total_jobs: string; last_started_at: Date | null }>(
      `SELECT COUNT(*)::int AS runs_count,
              COALESCE(SUM(total_jobs), 0)::int AS total_jobs,
              MAX(started_at) AS last_started_at
         FROM crawler_runs
        WHERE user_id = $1 AND started_at >= $2`,
      [userId, since]
    ),
    query<{ count: string }>(
      "SELECT COUNT(*)::int AS count FROM job_board_listings WHERE user_id = $1 AND crawled_at >= $2",
      [userId, since]
    ),
    query<{
      pass_count: string;
      reviewed: string;
      approved: string;
      rejected: string;
      last_finished_at: Date | null;
    }>(
      `SELECT COUNT(*)::int AS pass_count,
              COALESCE(SUM(reviewed), 0)::int AS reviewed,
              COALESCE(SUM(approved), 0)::int AS approved,
              COALESCE(SUM(rejected), 0)::int AS rejected,
              MAX(finished_at) AS last_finished_at
         FROM smart_search_runs
        WHERE user_id = $1 AND started_at >= $2`,
      [userId, since]
    ),
    query<{ count: string }>(
      `SELECT COUNT(*)::int AS count
         FROM job_board_listings
        WHERE user_id = $1
          AND ai_status = 'approved'
          AND is_duplicate = FALSE
          AND ai_reviewed_at >= $2`,
      [userId, since]
    )
  ]);

  const crawler = crawlerRuns.rows[0] ?? {};
  const ai = aiRuns.rows[0] ?? {};

  return {
    since: since.toISOString(),
    now: now.toISOString(),
    elapsedMs: Math.max(0, now.getTime() - since.getTime()),
    crawler: {
      runs: Number(crawler.runs_count ?? 0),
      jobsFound: Number(listingsFound.rows[0]?.count ?? 0),
      jobsSeenInRuns: Number(crawler.total_jobs ?? 0),
      lastStartedAt: crawler.last_started_at ?? null
    },
    aiReview: {
      passes: Number(ai.pass_count ?? 0),
      reviewed: Number(ai.reviewed ?? 0),
      approved: Number(ai.approved ?? 0),
      rejected: Number(ai.rejected ?? 0),
      matchingJobsAdded: Number(matchingJobs.rows[0]?.count ?? 0),
      lastFinishedAt: ai.last_finished_at ?? null
    }
  };
}
