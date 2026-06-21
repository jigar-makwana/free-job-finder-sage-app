import { query } from "../db/pool.js";
import { config } from "../config.js";
import { aiChatJson, withFairAiSlot } from "../lib/ai.js";
import { generateId } from "../lib/ids.js";
import type { RoleProfile } from "./roleProfiles.js";

// Free-tier guardrails. Brave-discovered career pages convert at ~45% (vs adzuna ~9%)
// yet used only ~90 of the 1000/month budget at 1/day — so lean in: 3/day per user
// (3 users x 3 x 30 = 270/month, still well under cap) surfaces ~3x more career pages.
const MONTHLY_CAP = 1000;
const PER_PROFILE_PER_DAY = 3;
const BRAVE_URL = "https://api.search.brave.com/res/v1/web/search";
const MAX_CRAWL_URLS = 8;

// Crawlable ATS hosts (the crawler has structured extractors for these).
const ATS_HOSTS = [
  "lever.co",
  "greenhouse.io",
  "ashbyhq.com",
  "smartrecruiters.com",
  "workable.com",
  "recruitee.com"
];
// Gated/aggregator hosts we intentionally do not crawl (blocked or out of scope).
const GATED_HOSTS = ["linkedin.com", "indeed.com", "glassdoor.com", "ziprecruiter.com", "monster.com", "dice.com"];

export function braveEnabled(): boolean {
  return Boolean(config.braveSearchKey);
}

function monthBucket(): string {
  return new Date().toISOString().slice(0, 7);
}

function safeJson<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch {
    const match = raw.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try {
      return JSON.parse(match[0]) as T;
    } catch {
      return null;
    }
  }
}

export async function canCallBrave(userId: string, profileId: string): Promise<{ ok: boolean; reason: string }> {
  if (!braveEnabled()) return { ok: false, reason: "not configured" };
  const result = await query<{ month_used: number; profile_today: number }>(
    `SELECT
       count(*) FILTER (WHERE month_bucket = $2)::int AS month_used,
       count(*) FILTER (WHERE user_id = $1 AND profile_id = $3 AND created_at >= date_trunc('day', NOW()))::int AS profile_today
     FROM web_search_api_usage WHERE provider = 'brave'`,
    [userId, monthBucket(), profileId]
  );
  const monthUsed = Number(result.rows[0]?.month_used ?? 0);
  const profileToday = Number(result.rows[0]?.profile_today ?? 0);
  if (monthUsed >= MONTHLY_CAP) return { ok: false, reason: "monthly cap reached" };
  if (profileToday >= PER_PROFILE_PER_DAY) return { ok: false, reason: "daily profile cap reached" };
  return { ok: true, reason: "ok" };
}

/** True for company career / ATS pages we can crawl; false for gated/junk domains. */
export function isCrawlableJobUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "https:" && u.protocol !== "http:") return false;
    const host = u.hostname.replace(/^www\./, "").toLowerCase();
    if (GATED_HOSTS.some((g) => host === g || host.endsWith(`.${g}`))) return false;
    if (ATS_HOSTS.some((a) => host === a || host.endsWith(`.${a}`))) return true;
    return /\/(careers?|jobs?)(\/|$|\?|#)/i.test(u.pathname);
  } catch {
    return false;
  }
}

async function planQuery(userId: string, profile: RoleProfile, profileFacts: string): Promise<string> {
  const fallback = [
    `"${profile.targetRole}"`,
    ...(profile.keywords ?? []).slice(0, 3),
    "careers (greenhouse OR lever OR ashby)"
  ]
    .filter(Boolean)
    .join(" ")
    .trim();
  try {
    const reply = await withFairAiSlot(userId, () =>
      aiChatJson([
        {
          role: "system",
          content:
            "Plan ONE web search query that surfaces COMPANY CAREER PAGES / ATS job listings (Greenhouse, " +
            "Lever, Ashby, etc.) for this US candidate. Return ONLY minified JSON {\"q\":string}. q should " +
            "include the role + a couple of skills and bias toward career/ATS pages. Under 120 chars. No " +
            "links to LinkedIn/Indeed/Glassdoor."
        },
        {
          role: "user",
          content: JSON.stringify({
            targetRole: profile.targetRole,
            keywords: profile.keywords,
            preferredStates: profile.preferredStates,
            profile: profileFacts || undefined
          })
        }
      ])
    );
    const parsed = safeJson<{ q?: string }>(reply);
    return typeof parsed?.q === "string" && parsed.q.trim() ? parsed.q.trim().slice(0, 160) : fallback;
  } catch {
    return fallback;
  }
}

type BraveResult = { title?: string; url?: string; description?: string };

async function braveSearch(q: string): Promise<{ results: BraveResult[]; status: string }> {
  const params = new URLSearchParams({ q, count: "20", country: "us", search_lang: "en" });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(`${BRAVE_URL}?${params.toString()}`, {
      signal: controller.signal,
      headers: { Accept: "application/json", "X-Subscription-Token": config.braveSearchKey }
    });
    const data = (await res.json()) as { web?: { results?: BraveResult[] }; error?: unknown };
    if (!res.ok) return { results: [], status: `http ${res.status}` };
    return { results: Array.isArray(data.web?.results) ? data.web!.results! : [], status: "ok" };
  } finally {
    clearTimeout(timer);
  }
}

async function stageResults(
  userId: string,
  profileId: string,
  q: string,
  results: BraveResult[],
  crawlable: Set<string>,
  searchRunId: string
): Promise<void> {
  for (let i = 0; i < results.length; i += 1) {
    const r = results[i];
    if (!r.url) continue;
    await query(
      `INSERT INTO web_search_results (id, user_id, profile_id, search_run_id, provider, query, result_url, title, snippet, rank, status)
       VALUES ($1, $2, $3, $4, 'brave', $5, $6, $7, $8, $9, $10)`,
      [
        generateId("wsr"),
        userId,
        profileId,
        searchRunId,
        q.slice(0, 500),
        r.url.slice(0, 1000),
        (r.title ?? "").slice(0, 300),
        (r.description ?? "").slice(0, 1000),
        i + 1,
        crawlable.has(r.url) ? "queued_for_crawl" : "skipped"
      ]
    );
  }
}

async function recordUsage(opts: {
  userId: string;
  profileId: string;
  searchRunId: string;
  query: string;
  status: string;
  rawResults: number;
  stagedLinks: number;
  error?: string;
}): Promise<void> {
  await query(
    `INSERT INTO web_search_api_usage
       (id, provider, user_id, profile_id, search_run_id, query, status, api_calls, raw_results, staged_links, error, month_bucket)
     VALUES ($1, 'brave', $2, $3, $4, $5, $6, 1, $7, $8, $9, $10)`,
    [
      generateId("usage"),
      opts.userId,
      opts.profileId,
      opts.searchRunId,
      opts.query.slice(0, 500),
      opts.status,
      opts.rawResults,
      opts.stagedLinks,
      opts.error ?? null,
      monthBucket()
    ]
  );
}

/**
 * One budgeted Brave discovery search for one profile: gate on quota, AI-plan a
 * query aimed at career/ATS pages, search, stage the links, and return the
 * crawlable URLs for the caller to feed into the existing crawl path (the
 * crawled jobs then go through AI review like everything else). Every call is
 * recorded for the budget.
 */
export async function runBraveDiscovery(
  userId: string,
  profile: RoleProfile,
  profileFacts = ""
): Promise<{ urls: string[]; status: string }> {
  const gate = await canCallBrave(userId, profile.id);
  if (!gate.ok) return { urls: [], status: `skipped: ${gate.reason}` };

  const q = await planQuery(userId, profile, profileFacts);
  // One id ties this search's staged links (web_search_results) to its usage-ledger row,
  // so the conversion columns (reviewed/matches) can later be filled from the outcomes.
  const searchRunId = generateId("wsrun");
  try {
    const { results, status } = await braveSearch(q);
    const crawlUrls: string[] = [];
    const crawlable = new Set<string>();
    for (const r of results) {
      if (r.url && crawlUrls.length < MAX_CRAWL_URLS && isCrawlableJobUrl(r.url) && !crawlable.has(r.url)) {
        crawlable.add(r.url);
        crawlUrls.push(r.url);
      }
    }
    await stageResults(userId, profile.id, q, results, crawlable, searchRunId);
    await recordUsage({
      userId,
      profileId: profile.id,
      searchRunId,
      query: q,
      status: status === "ok" ? "ok" : "error",
      rawResults: results.length,
      stagedLinks: crawlUrls.length,
      error: status === "ok" ? undefined : status
    });
    return { urls: crawlUrls, status };
  } catch (error) {
    await recordUsage({
      userId,
      profileId: profile.id,
      searchRunId,
      query: q,
      status: "error",
      rawResults: 0,
      stagedLinks: 0,
      error: error instanceof Error ? error.message : "unknown"
    });
    return { urls: [], status: "error" };
  }
}

/**
 * Fill the conversion columns on Brave usage-ledger rows from the FINAL outcomes of their
 * staged links: a search's links (web_search_results, tied by search_run_id) are joined to
 * the listings they produced (by source_url) and counted as crawled / reviewed / matched.
 * This completes the "API calls -> raw -> staged -> crawled -> approved-match" funnel per
 * search run. Idempotent (only touches rows whose counts changed); run from the cron.
 */
export async function updateWebSearchConversion(): Promise<number> {
  const result = await query(
    `UPDATE web_search_api_usage u
        SET crawled_jobs = c.crawled, reviewed = c.reviewed, matches = c.matches
       FROM (
         SELECT w.search_run_id,
                count(DISTINCT l.id)::int AS crawled,
                count(DISTINCT l.id) FILTER (WHERE l.ai_status IN ('approved','rejected'))::int AS reviewed,
                count(DISTINCT l.id) FILTER (WHERE l.ai_status='approved' AND NOT l.is_duplicate)::int AS matches
           FROM web_search_results w
           JOIN job_board_listings l ON l.user_id = w.user_id AND l.source_url = w.result_url
          WHERE w.search_run_id IS NOT NULL
          GROUP BY w.search_run_id
       ) c
      WHERE u.search_run_id = c.search_run_id
        AND (u.crawled_jobs IS DISTINCT FROM c.crawled
             OR u.reviewed IS DISTINCT FROM c.reviewed
             OR u.matches IS DISTINCT FROM c.matches)`
  );
  return result.rowCount ?? 0;
}
