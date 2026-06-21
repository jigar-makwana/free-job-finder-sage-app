import { config } from "../config.js";
import { query } from "../db/pool.js";
import { recordAppEventSafe, type AppEventLevel } from "./appEvents.js";

export type AdminHealthStatus = "healthy" | "degraded" | "down" | "unknown";

export type AdminHealthCheck = {
  service: string;
  status: AdminHealthStatus;
  latencyMs: number | null;
  checkedAt: Date;
  details: Record<string, unknown>;
};

export type AdminMetrics = {
  users: {
    total: number;
    admins: number;
    mfaEnabled: number;
    disabled: number;
    active: number;
  };
  crawler: {
    runs24h: number;
    jobsFound24h: number;
    lastFinishedAt: Date | null;
  };
  smartSearch: {
    runs24h: number;
    reviewed24h: number;
    approved24h: number;
    rejected24h: number;
    lastFinishedAt: Date | null;
  };
  listings: {
    found24h: number;
    pendingReview: number;
    approved: number;
    rejected: number;
  };
  memory: {
    semanticItems: number | null;
    profileFacts: number;
    activeProfileFacts: number;
    draftProfileFacts: number;
  };
};

type AppEventRow = {
  id: string;
  user_id: string | null;
  service: string;
  level: "info" | "warn" | "error";
  event: string;
  message: string;
  metadata: Record<string, unknown>;
  created_at: Date;
};

export type AdminLogEvent = {
  id: string;
  userId: string | null;
  service: string;
  level: "info" | "warn" | "error";
  event: string;
  message: string;
  metadata: Record<string, unknown>;
  createdAt: Date;
};

const HEALTH_TIMEOUT_MS = 2500;
// A full smart-search tick can legitimately take up to ~45 min (3-4 users x up to
// SMART_SEARCH_CYCLE_CAP AI reviews), and `concurrencyPolicy: Forbid` skips overlapping
// */20 firings — so a 45-min threshold tripped on every heavy tick (false "degraded").
// 90 min only alarms on a genuine multi-cycle stall (which we DO want logged — a stalled
// tick is exactly the kind of real outage this signal is for).
const STALE_SMART_SEARCH_MS = 90 * 60 * 1000;

function numberValue(value: unknown): number {
  return Number(value ?? 0);
}

async function time<T>(run: () => Promise<T>): Promise<{ value: T; latencyMs: number }> {
  const started = Date.now();
  const value = await run();
  return { value, latencyMs: Date.now() - started };
}

async function checkHttpService(service: string, url: string): Promise<AdminHealthCheck> {
  const checkedAt = new Date();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
  const started = Date.now();
  try {
    const response = await fetch(url, { signal: controller.signal });
    const latencyMs = Date.now() - started;
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = await response.text().catch(() => "");
    }
    return {
      service,
      status: response.ok ? "healthy" : "degraded",
      latencyMs,
      checkedAt,
      details: { url, httpStatus: response.status, body }
    };
  } catch (error) {
    return {
      service,
      status: "down",
      latencyMs: Date.now() - started,
      checkedAt,
      details: { url, error: error instanceof Error ? error.message : String(error) }
    };
  } finally {
    clearTimeout(timeout);
  }
}

function scheduledStatus(lastFinishedAt: Date | null, staleMs: number): AdminHealthStatus {
  if (!lastFinishedAt) return "unknown";
  return Date.now() - new Date(lastFinishedAt).getTime() > staleMs ? "degraded" : "healthy";
}

function healthEventLevel(status: AdminHealthStatus): AppEventLevel {
  return status === "down" ? "error" : "warn";
}

function healthEventMetadata(check: AdminHealthCheck): Record<string, unknown> {
  return {
    status: check.status,
    latencyMs: check.latencyMs,
    checkedAt: check.checkedAt,
    httpStatus: check.details.httpStatus,
    url: check.details.url,
    error: check.details.error,
    lastFinishedAt: check.details.lastFinishedAt,
    lastStatus: check.details.lastStatus
  };
}

function recordHealthFailures(services: AdminHealthCheck[]): void {
  for (const check of services) {
    if (check.status === "healthy") continue;
    void recordAppEventSafe({
      service: check.service,
      level: healthEventLevel(check.status),
      event: "admin.health.non_healthy",
      message: `Admin health check reported ${check.service} as ${check.status}`,
      metadata: healthEventMetadata(check)
    });
  }
}

export async function getAdminHealth(): Promise<{ services: AdminHealthCheck[] }> {
  const services: AdminHealthCheck[] = [];
  const checkedAt = new Date();

  try {
    const { latencyMs } = await time(() => query("SELECT 1"));
    services.push({
      service: "postgres",
      status: "healthy",
      latencyMs,
      checkedAt,
      details: { database: "reachable" }
    });
  } catch (error) {
    services.push({
      service: "postgres",
      status: "down",
      latencyMs: null,
      checkedAt,
      details: { error: error instanceof Error ? error.message : String(error) }
    });
  }

  services.push({
    service: "api",
    status: "healthy",
    latencyMs: null,
    checkedAt,
    details: { uptimeSeconds: Math.round(process.uptime()) }
  });

  const [app, gateway, crawler] = await Promise.all([
    checkHttpService("app", `${config.appServiceUrl}/health`),
    checkHttpService("ai-gateway", `${config.aiGatewayUrl}/health`),
    checkHttpService("job-crawler", `${config.crawlerServiceUrl}/health`)
  ]);
  services.push(app, gateway, crawler);

  const [crawlerRun, smartRun] = await Promise.all([
    query<{ finished_at: Date | null; status: string | null }>(
      "SELECT finished_at, status FROM crawler_runs ORDER BY finished_at DESC LIMIT 1"
    ),
    query<{ finished_at: Date | null; status: string | null }>(
      "SELECT finished_at, status FROM smart_search_runs ORDER BY finished_at DESC LIMIT 1"
    )
  ]);

  const crawlerLast = crawlerRun.rows[0] ?? { finished_at: null, status: null };
  const smartLast = smartRun.rows[0] ?? { finished_at: null, status: null };
  const smartScheduleStatus = scheduledStatus(smartLast.finished_at, STALE_SMART_SEARCH_MS);
  services.push({
    service: "crawler-schedule",
    status: smartScheduleStatus,
    latencyMs: null,
    checkedAt,
    details: {
      lastFinishedAt: smartLast.finished_at,
      lastStatus: smartLast.status,
      source: "smart-search-cron",
      note: "Legacy crawler-cron is intentionally suspended; smart-search-cron runs crawl + AI review for every user.",
      legacyCrawlerLastFinishedAt: crawlerLast.finished_at,
      legacyCrawlerLastStatus: crawlerLast.status
    }
  });

  services.push({
    service: "smart-search-schedule",
    status: smartScheduleStatus,
    latencyMs: null,
    checkedAt,
    details: { lastFinishedAt: smartLast.finished_at, lastStatus: smartLast.status }
  });

  recordHealthFailures(services);
  return { services };
}

async function optionalCount(sql: string): Promise<number | null> {
  try {
    const result = await query<{ count: string }>(sql);
    return Number(result.rows[0]?.count ?? 0);
  } catch {
    return null;
  }
}

export async function getAdminMetrics(): Promise<AdminMetrics> {
  const activeThreshold = new Date(Date.now() - 2 * 60 * 1000);
  const past24h = new Date(Date.now() - 24 * 60 * 60 * 1000);

  const [
    users,
    active,
    crawler,
    listings24h,
    smart,
    listingStatuses,
    profileFacts,
    semanticItems
  ] = await Promise.all([
    query<{ total: string; admins: string; mfa_enabled: string; disabled: string }>(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE is_admin = TRUE AND mfa_enabled = TRUE AND disabled_at IS NULL)::int AS admins,
              COUNT(*) FILTER (WHERE mfa_enabled = TRUE)::int AS mfa_enabled,
              COUNT(*) FILTER (WHERE disabled_at IS NOT NULL)::int AS disabled
         FROM users`
    ),
    query<{ count: string }>("SELECT COUNT(*)::int AS count FROM user_activity WHERE last_seen_at >= $1", [
      activeThreshold
    ]),
    query<{ runs: string; jobs: string; last_finished_at: Date | null }>(
      `SELECT COUNT(*)::int AS runs,
              COALESCE(SUM(total_jobs), 0)::int AS jobs,
              MAX(finished_at) AS last_finished_at
         FROM crawler_runs
        WHERE finished_at >= $1`,
      [past24h]
    ),
    query<{ count: string }>(
      "SELECT COUNT(*)::int AS count FROM job_board_listings WHERE crawled_at >= $1",
      [past24h]
    ),
    query<{
      runs: string;
      reviewed: string;
      approved: string;
      rejected: string;
      last_finished_at: Date | null;
    }>(
      `SELECT COUNT(*)::int AS runs,
              COALESCE(SUM(reviewed), 0)::int AS reviewed,
              COALESCE(SUM(approved), 0)::int AS approved,
              COALESCE(SUM(rejected), 0)::int AS rejected,
              MAX(finished_at) AS last_finished_at
         FROM smart_search_runs
        WHERE finished_at >= $1`,
      [past24h]
    ),
    query<{ ai_status: string; count: string }>(
      `SELECT ai_status, COUNT(*)::int AS count
         FROM job_board_listings
        GROUP BY ai_status`
    ),
    query<{ total: string; active: string; draft: string }>(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE status = 'active')::int AS active,
              COUNT(*) FILTER (WHERE status = 'draft')::int AS draft
         FROM profile_facts`
    ),
    // Join users so orphaned rows (from any non-cascading deletion) never inflate the count.
    optionalCount("SELECT COUNT(*)::int AS count FROM memory_items m JOIN users u ON u.id = m.user_id")
  ]);

  const listingCounts = new Map(listingStatuses.rows.map((row) => [row.ai_status, Number(row.count)]));
  const userRow = users.rows[0];
  const crawlerRow = crawler.rows[0];
  const smartRow = smart.rows[0];
  const profileRow = profileFacts.rows[0];

  return {
    users: {
      total: numberValue(userRow?.total),
      admins: numberValue(userRow?.admins),
      mfaEnabled: numberValue(userRow?.mfa_enabled),
      disabled: numberValue(userRow?.disabled),
      active: numberValue(active.rows[0]?.count)
    },
    crawler: {
      runs24h: numberValue(crawlerRow?.runs),
      jobsFound24h: numberValue(crawlerRow?.jobs),
      lastFinishedAt: crawlerRow?.last_finished_at ?? null
    },
    smartSearch: {
      runs24h: numberValue(smartRow?.runs),
      reviewed24h: numberValue(smartRow?.reviewed),
      approved24h: numberValue(smartRow?.approved),
      rejected24h: numberValue(smartRow?.rejected),
      lastFinishedAt: smartRow?.last_finished_at ?? null
    },
    listings: {
      found24h: numberValue(listings24h.rows[0]?.count),
      pendingReview: listingCounts.get("pending") ?? 0,
      approved: listingCounts.get("approved") ?? 0,
      rejected: listingCounts.get("rejected") ?? 0
    },
    memory: {
      semanticItems,
      profileFacts: numberValue(profileRow?.total),
      activeProfileFacts: numberValue(profileRow?.active),
      draftProfileFacts: numberValue(profileRow?.draft)
    }
  };
}

export async function listAdminLogs(options: {
  service?: string;
  level?: "info" | "warn" | "error";
  limit?: number;
} = {}): Promise<AdminLogEvent[]> {
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (options.service) {
    params.push(options.service);
    conditions.push(`service = $${params.length}`);
  }
  if (options.level) {
    params.push(options.level);
    conditions.push(`level = $${params.length}`);
  }
  const limit = Math.min(200, Math.max(1, options.limit ?? 50));
  params.push(limit);
  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const result = await query<AppEventRow>(
    `SELECT id, user_id, service, level, event, message, metadata, created_at
       FROM app_events
       ${where}
      ORDER BY created_at DESC
      LIMIT $${params.length}`,
    params
  );
  return result.rows.map((row) => ({
    id: row.id,
    userId: row.user_id,
    service: row.service,
    level: row.level,
    event: row.event,
    message: row.message,
    metadata: row.metadata ?? {},
    createdAt: row.created_at
  }));
}

/**
 * Per-bucket, per-service error/warning counts for the admin chart, over an
 * arbitrary [from, to] window. Buckets are hourly when the span is <= 48h, else
 * daily. Also returns the distinct service list for the Service filter dropdown.
 */
export async function getEventStats(opts: { fromMs?: number; toMs?: number } = {}): Promise<{
  labels: string[];
  granularity: "hour" | "day";
  services: string[];
  byService: Record<string, { errors: number[]; warnings: number[] }>;
}> {
  const toMs = opts.toMs && Number.isFinite(opts.toMs) ? opts.toMs : Date.now();
  const fromMs = Math.min(
    opts.fromMs && Number.isFinite(opts.fromMs) ? opts.fromMs : toMs - 14 * 86400000,
    toMs - 1000
  );
  const granularity: "hour" | "day" = toMs - fromMs <= 48 * 3600 * 1000 ? "hour" : "day";
  const stepMs = granularity === "hour" ? 3600000 : 86400000;
  const fmt = granularity === "hour" ? "YYYY-MM-DD HH24:00" : "YYYY-MM-DD";

  // Bucket labels in UTC, aligned to the granularity, capped to keep payload sane.
  const labelFor = (ms: number) =>
    granularity === "hour"
      ? `${new Date(ms).toISOString().slice(0, 13).replace("T", " ")}:00`
      : new Date(ms).toISOString().slice(0, 10);
  const start =
    granularity === "hour"
      ? Math.floor(fromMs / 3600000) * 3600000
      : Date.UTC(new Date(fromMs).getUTCFullYear(), new Date(fromMs).getUTCMonth(), new Date(fromMs).getUTCDate());
  const labels: string[] = [];
  for (let t = start; t <= toMs && labels.length < 1000; t += stepMs) labels.push(labelFor(t));
  const labelIndex = new Map(labels.map((l, i) => [l, i]));

  const [stats, serviceRows] = await Promise.all([
    query<{ bucket: string; service: string; errors: number; warnings: number }>(
      `SELECT to_char(date_trunc($1, created_at AT TIME ZONE 'UTC'), $2) AS bucket,
              service,
              count(*) FILTER (WHERE level = 'error')::int AS errors,
              count(*) FILTER (WHERE level = 'warn')::int  AS warnings
         FROM app_events
        WHERE created_at >= to_timestamp($3 / 1000.0) AND created_at <= to_timestamp($4 / 1000.0)
        GROUP BY 1, 2`,
      [granularity, fmt, fromMs, toMs]
    ),
    query<{ service: string }>("SELECT DISTINCT service FROM app_events ORDER BY service")
  ]);

  const services = serviceRows.rows.map((r) => r.service);
  const byService: Record<string, { errors: number[]; warnings: number[] }> = {};
  for (const s of services) {
    byService[s] = { errors: new Array(labels.length).fill(0), warnings: new Array(labels.length).fill(0) };
  }
  for (const row of stats.rows) {
    const idx = labelIndex.get(row.bucket);
    if (idx === undefined || !byService[row.service]) continue;
    byService[row.service].errors[idx] = Number(row.errors);
    byService[row.service].warnings[idx] = Number(row.warnings);
  }
  return { labels, granularity, services, byService };
}

/** Per-day crawled / reviewed / matches(approved) per user (+ aggregate) and the
 *  current pending backlog per user — powers the per-user throughput chart. */
export async function getThroughput(daysWindow = 14): Promise<{
  days: string[];
  users: string[];
  byUser: Record<string, { crawled: number[]; reviewed: number[]; approved: number[]; pending: number }>;
  all: { crawled: number[]; reviewed: number[]; approved: number[]; pending: number };
}> {
  const n = Math.min(90, Math.max(1, Math.floor(daysWindow)));
  const [crawledRows, reviewedRows, pendingRows, userRows] = await Promise.all([
    query<{ day: string; display_name: string; c: number }>(
      `SELECT to_char(date_trunc('day', l.crawled_at), 'YYYY-MM-DD') AS day, u.display_name, count(*)::int AS c
         FROM job_board_listings l JOIN users u ON u.id = l.user_id
        WHERE l.crawled_at >= CURRENT_DATE - ($1::int - 1) * INTERVAL '1 day' GROUP BY 1, 2`,
      [n]
    ),
    query<{ day: string; display_name: string; reviewed: number; approved: number }>(
      `SELECT to_char(date_trunc('day', l.ai_reviewed_at), 'YYYY-MM-DD') AS day, u.display_name,
              count(*)::int AS reviewed,
              count(*) FILTER (WHERE l.ai_status = 'approved')::int AS approved
         FROM job_board_listings l JOIN users u ON u.id = l.user_id
        WHERE l.ai_reviewed_at >= CURRENT_DATE - ($1::int - 1) * INTERVAL '1 day' GROUP BY 1, 2`,
      [n]
    ),
    query<{ display_name: string; pending: number }>(
      `SELECT u.display_name, count(*)::int AS pending
         FROM job_board_listings l JOIN users u ON u.id = l.user_id
        WHERE l.ai_status = 'pending' GROUP BY 1`
    ),
    query<{ display_name: string }>("SELECT display_name FROM users ORDER BY display_name")
  ]);

  const days: string[] = [];
  const now = new Date();
  for (let i = n - 1; i >= 0; i -= 1) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - i));
    days.push(d.toISOString().slice(0, 10));
  }
  const di = new Map(days.map((d, i) => [d, i]));
  const users = userRows.rows.map((r) => r.display_name);
  const blank = () => ({ crawled: new Array(n).fill(0), reviewed: new Array(n).fill(0), approved: new Array(n).fill(0), pending: 0 });
  const byUser: Record<string, ReturnType<typeof blank>> = {};
  for (const u of users) byUser[u] = blank();
  const all = blank();

  for (const r of crawledRows.rows) {
    const i = di.get(r.day);
    if (i === undefined) continue;
    if (byUser[r.display_name]) byUser[r.display_name].crawled[i] += Number(r.c);
    all.crawled[i] += Number(r.c);
  }
  for (const r of reviewedRows.rows) {
    const i = di.get(r.day);
    if (i === undefined) continue;
    if (byUser[r.display_name]) {
      byUser[r.display_name].reviewed[i] += Number(r.reviewed);
      byUser[r.display_name].approved[i] += Number(r.approved);
    }
    all.reviewed[i] += Number(r.reviewed);
    all.approved[i] += Number(r.approved);
  }
  for (const r of pendingRows.rows) {
    if (byUser[r.display_name]) byUser[r.display_name].pending = Number(r.pending);
    all.pending += Number(r.pending);
  }
  return { days, users, byUser, all };
}

/**
 * Per-provider job-source status (activity + conversion from listings) and the
 * monthly quota usage for budgeted web-search providers. Powers the admin
 * "Job Sources & Quotas" panel. Aggregate-only (no per-user identity).
 */
export async function getJobSourceStatus(): Promise<{
  providers: Array<{
    provider: string;
    kind: string;
    status: "active" | "idle" | "planned" | "exhausted";
    results24h: number;
    lastActivityAt: Date | null;
    crawled: number;
    approved: number;
    rejected: number;
    pending: number;
    apiCalls: number;
    rawResults: number;
    stagedLinks: number;
  }>;
  quotas: Array<{ provider: string; used: number; limit: number; monthBucket: string }>;
}> {
  const monthBucket = new Date().toISOString().slice(0, 7);
  const [convRows, recentRows, usageRows, discoveryConvRows] = await Promise.all([
    query<{ provider: string; crawled: number; approved: number; rejected: number; pending: number }>(
      `SELECT COALESCE(NULLIF(provider, ''), 'unknown') AS provider,
              count(*)::int AS crawled,
              count(*) FILTER (WHERE ai_status='approved')::int AS approved,
              count(*) FILTER (WHERE ai_status='rejected')::int AS rejected,
              count(*) FILTER (WHERE ai_status='pending')::int AS pending
         FROM job_board_listings GROUP BY 1`
    ),
    query<{ provider: string; results24h: number; last_activity: Date | null }>(
      `SELECT COALESCE(NULLIF(provider, ''), 'unknown') AS provider,
              count(*) FILTER (WHERE crawled_at > NOW() - INTERVAL '24 hours')::int AS results24h,
              max(crawled_at) AS last_activity
         FROM job_board_listings GROUP BY 1`
    ),
    query<{ provider: string; used: number; raw_results: number; staged_links: number; last_call: Date | null }>(
      `SELECT provider,
              COALESCE(sum(api_calls), 0)::int  AS used,
              COALESCE(sum(raw_results), 0)::int  AS raw_results,
              COALESCE(sum(staged_links), 0)::int AS staged_links,
              max(created_at) AS last_call
         FROM web_search_api_usage WHERE month_bucket = $1 GROUP BY 1`,
      [monthBucket]
    ),
    // Discovery providers (Brave) feed URLs into the crawl, so their jobs are
    // labeled with the CRAWLER's provider. Attribute them back via source_url so the
    // discovery provider's conversion (crawled/approved) actually shows.
    query<{ provider: string; crawled: number; approved: number; rejected: number; pending: number }>(
      `SELECT w.provider,
              count(l.id)::int AS crawled,
              count(l.id) FILTER (WHERE l.ai_status='approved')::int AS approved,
              count(l.id) FILTER (WHERE l.ai_status='rejected')::int AS rejected,
              count(l.id) FILTER (WHERE l.ai_status='pending')::int AS pending
         FROM web_search_results w
         JOIN job_board_listings l ON l.source_url = w.result_url
        GROUP BY w.provider`
    )
  ]);

  const kind: Record<string, string> = {
    adzuna: "aggregator-api",
    remotive: "keyless-api",
    arbeitnow: "keyless-api",
    jobicy: "keyless-api",
    jooble: "finite-credit-api",
    linkedin: "board-search",
    generic: "career-page",
    llm: "llm-extract",
    serpapi: "web-search",
    brave: "web-search"
  };
  const budget: Record<string, number> = { serpapi: 250, brave: 1000 };

  const conv = new Map(convRows.rows.map((r) => [r.provider, r]));
  const recent = new Map(recentRows.rows.map((r) => [r.provider, r]));
  const usage = new Map(usageRows.rows.map((r) => [r.provider, r]));
  const discovery = new Map(discoveryConvRows.rows.map((r) => [r.provider, r]));

  // Providers present in data + the planned budgeted ones (so the roadmap shows).
  const names = new Set<string>([...conv.keys(), ...usage.keys(), "serpapi", "brave", "jooble"]);
  const providers = [...names]
    .map((provider) => {
      const c = conv.get(provider);
      const r = recent.get(provider);
      const u = usage.get(provider);
      const d = discovery.get(provider); // jobs from this provider's discovered URLs
      // Direct (provider-labeled) + discovery-attributed (by source_url) conversion.
      const crawled = (c ? Number(c.crawled) : 0) + (d ? Number(d.crawled) : 0);
      const approved = (c ? Number(c.approved) : 0) + (d ? Number(d.approved) : 0);
      const rejected = (c ? Number(c.rejected) : 0) + (d ? Number(d.rejected) : 0);
      const pending = (c ? Number(c.pending) : 0) + (d ? Number(d.pending) : 0);
      const results24h = r ? Number(r.results24h) : 0;
      const apiCalls = u ? Number(u.used) : 0;
      const lastActivityAt = r?.last_activity ?? u?.last_call ?? null;
      const hasActivity = crawled > 0 || apiCalls > 0;
      const recentlyActive =
        results24h > 0 ||
        (u?.last_call != null && Date.now() - new Date(u.last_call).getTime() < 24 * 3600 * 1000);
      let status: "active" | "idle" | "planned" | "exhausted" =
        !hasActivity ? "planned" : recentlyActive ? "active" : "idle";
      // Budgeted web-search providers that hit their monthly free-tier cap: skip gracefully
      // (the canCall gate already does), but surface it so the admin knows why a provider
      // stopped contributing this month (the quota gauge also shows it as over).
      const providerBudget = budget[provider] ?? 0;
      if (providerBudget > 0 && apiCalls >= providerBudget) status = "exhausted";
      return {
        provider,
        kind: kind[provider] ?? "other",
        status,
        results24h,
        lastActivityAt,
        crawled,
        approved,
        rejected,
        pending,
        apiCalls,
        rawResults: u ? Number(u.raw_results) : 0,
        stagedLinks: u ? Number(u.staged_links) : 0
      };
    })
    .sort((a, b) => b.crawled + b.apiCalls - (a.crawled + a.apiCalls));

  const quotas = Object.entries(budget).map(([provider, limit]) => ({
    provider,
    used: Number(usage.get(provider)?.used ?? 0),
    limit,
    monthBucket
  }));

  return { providers, quotas };
}

/** Recent staged web-search discovery links (Brave etc.) — the raw URLs found
 *  before crawl/AI review. Aggregate, no per-user identity exposed. */
export async function getWebSearchDiscovery(limit = 50): Promise<
  Array<{ provider: string; query: string; resultUrl: string; title: string; status: string; createdAt: Date }>
> {
  const result = await query<{
    provider: string;
    query: string | null;
    result_url: string;
    title: string | null;
    status: string;
    created_at: Date;
  }>(
    `SELECT provider, query, result_url, title, status, created_at
       FROM web_search_results ORDER BY created_at DESC LIMIT $1`,
    [Math.min(200, Math.max(1, Math.floor(limit)))]
  );
  return result.rows.map((r) => ({
    provider: r.provider,
    query: r.query ?? "",
    resultUrl: r.result_url,
    title: r.title ?? "",
    status: r.status,
    createdAt: r.created_at
  }));
}

/** Delete app_events older than `days` so the table (and its charts) stay fast. */
export async function pruneOldAppEvents(days = 60): Promise<number> {
  const result = await query(
    "DELETE FROM app_events WHERE created_at < NOW() - ($1::int * INTERVAL '1 day')",
    [Math.max(1, Math.floor(days))]
  );
  return result.rowCount ?? 0;
}

async function probeAiHost(
  name: string,
  url: string
): Promise<{ name: string; status: string; latencyMs: number | null }> {
  if (!url) return { name, status: "not configured", latencyMs: null };
  const start = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2500);
  try {
    const res = await fetch(url, { signal: controller.signal });
    return { name, status: res.ok ? "up" : `http ${res.status}`, latencyMs: Date.now() - start };
  } catch {
    return { name, status: "unreachable", latencyMs: null };
  } finally {
    clearTimeout(timer);
  }
}

export type Observability = {
  errorsLastHour: number;
  throughput: { days: string[]; crawled: number[]; reviewed: number[] };
  ticks: Array<{
    displayName: string;
    finishedAt: Date | null;
    durationMs: number;
    reviewed: number;
    approved: number;
    rejected: number;
    status: string;
    overran: boolean;
  }>;
  providers: Array<{ provider: string; pending: number; approved: number; rejected: number }>;
  users: Array<{
    displayName: string;
    lastSeenAt: Date | null;
    lastMatchAt: Date | null;
    matches24h: number;
    approvedTotal: number;
  }>;
  tables: Array<{ table: string; rows: number; size: string }>;
  aiHosts: Array<{ name: string; status: string; latencyMs: number | null }>;
};

/** One-shot aggregate powering the admin observability panels. */
export async function getObservability(): Promise<Observability> {
  const n = 14;
  const overranMs = 20 * 60 * 1000;
  const llamaUrl = (process.env.LLAMA_CPP_BASE_URL ?? "").replace(/\/$/, "");
  const ollamaUrl = (process.env.OLLAMA_BASE_URL ?? "").replace(/\/$/, "");

  const [errH, crawledRows, reviewedRows, tickRows, providerRows, userRows, tableRows, llamaHost, ollamaHost] =
    await Promise.all([
      query<{ c: number }>(
        "SELECT count(*)::int AS c FROM app_events WHERE level='error' AND created_at > NOW() - INTERVAL '1 hour'"
      ),
      query<{ day: string; c: number }>(
        `SELECT to_char(date_trunc('day', crawled_at), 'YYYY-MM-DD') AS day, count(*)::int AS c
           FROM job_board_listings WHERE crawled_at >= CURRENT_DATE - ($1::int - 1) * INTERVAL '1 day' GROUP BY 1`,
        [n]
      ),
      query<{ day: string; c: number }>(
        `SELECT to_char(date_trunc('day', ai_reviewed_at), 'YYYY-MM-DD') AS day, count(*)::int AS c
           FROM job_board_listings WHERE ai_reviewed_at >= CURRENT_DATE - ($1::int - 1) * INTERVAL '1 day' GROUP BY 1`,
        [n]
      ),
      query<{
        display_name: string | null;
        finished_at: Date | null;
        duration_ms: number | null;
        reviewed: number | null;
        approved: number | null;
        rejected: number | null;
        status: string | null;
      }>(
        `SELECT u.display_name, s.finished_at, s.duration_ms, s.reviewed, s.approved, s.rejected, s.status
           FROM smart_search_runs s LEFT JOIN users u ON u.id = s.user_id
          ORDER BY s.finished_at DESC NULLS LAST LIMIT 12`
      ),
      query<{ provider: string; pending: number; approved: number; rejected: number }>(
        `SELECT COALESCE(NULLIF(provider, ''), 'unknown') AS provider,
                count(*) FILTER (WHERE ai_status='pending')::int  AS pending,
                count(*) FILTER (WHERE ai_status='approved')::int AS approved,
                count(*) FILTER (WHERE ai_status='rejected')::int AS rejected
           FROM job_board_listings GROUP BY 1 ORDER BY approved DESC, pending DESC`
      ),
      query<{
        display_name: string;
        last_seen_at: Date | null;
        last_match: Date | null;
        matches24h: number;
        approved_total: number;
      }>(
        `SELECT u.display_name, a.last_seen_at,
                (SELECT max(ai_reviewed_at) FROM job_board_listings l WHERE l.user_id=u.id AND l.ai_status='approved' AND l.is_duplicate=false) AS last_match,
                (SELECT count(*) FROM job_board_listings l WHERE l.user_id=u.id AND l.ai_status='approved' AND l.is_duplicate=false AND l.ai_reviewed_at > NOW()-INTERVAL '24 hours')::int AS matches24h,
                (SELECT count(*) FROM job_board_listings l WHERE l.user_id=u.id AND l.ai_status='approved' AND l.is_duplicate=false)::int AS approved_total
           FROM users u LEFT JOIN user_activity a ON a.user_id=u.id ORDER BY u.display_name`
      ),
      query<{ tbl: string; rows: number; size: string }>(
        `SELECT relname AS tbl, n_live_tup::int AS rows, pg_size_pretty(pg_total_relation_size(relid)) AS size
           FROM pg_stat_user_tables ORDER BY pg_total_relation_size(relid) DESC LIMIT 8`
      ),
      probeAiHost("llama.cpp (chat)", llamaUrl ? `${llamaUrl}/models` : ""),
      probeAiHost("Ollama (embeddings)", ollamaUrl ? `${ollamaUrl}/api/version` : "")
    ]);

  const days: string[] = [];
  const now = new Date();
  for (let i = n - 1; i >= 0; i -= 1) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - i));
    days.push(d.toISOString().slice(0, 10));
  }
  const di = new Map(days.map((d, i) => [d, i]));
  const crawled = new Array(n).fill(0);
  const reviewed = new Array(n).fill(0);
  for (const r of crawledRows.rows) {
    const i = di.get(r.day);
    if (i !== undefined) crawled[i] = Number(r.c);
  }
  for (const r of reviewedRows.rows) {
    const i = di.get(r.day);
    if (i !== undefined) reviewed[i] = Number(r.c);
  }

  return {
    errorsLastHour: Number(errH.rows[0]?.c ?? 0),
    throughput: { days, crawled, reviewed },
    ticks: tickRows.rows.map((r) => ({
      displayName: r.display_name ?? "—",
      finishedAt: r.finished_at,
      durationMs: Number(r.duration_ms ?? 0),
      reviewed: Number(r.reviewed ?? 0),
      approved: Number(r.approved ?? 0),
      rejected: Number(r.rejected ?? 0),
      status: r.status ?? "?",
      overran: Number(r.duration_ms ?? 0) > overranMs
    })),
    providers: providerRows.rows.map((r) => ({
      provider: r.provider,
      pending: Number(r.pending),
      approved: Number(r.approved),
      rejected: Number(r.rejected)
    })),
    users: userRows.rows.map((r) => ({
      displayName: r.display_name,
      lastSeenAt: r.last_seen_at,
      lastMatchAt: r.last_match,
      matches24h: Number(r.matches24h),
      approvedTotal: Number(r.approved_total)
    })),
    tables: tableRows.rows.map((r) => ({ table: r.tbl, rows: Number(r.rows), size: r.size })),
    aiHosts: [llamaHost, ollamaHost]
  };
}
