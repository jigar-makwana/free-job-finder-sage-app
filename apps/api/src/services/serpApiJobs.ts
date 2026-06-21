import { query } from "../db/pool.js";
import { config } from "../config.js";
import { aiChatJson, withFairAiSlot } from "../lib/ai.js";
import { generateId } from "../lib/ids.js";
import type { CrawledJob } from "../types.js";
import type { RoleProfile } from "./roleProfiles.js";

// Free-tier guardrails (see docs/job-discovery-expansion-progress.md + apikey.md).
const MONTHLY_CAP = 250; // global, across all users
const PER_USER_PER_DAY = 2;
const SERP_URL = "https://serpapi.com/search.json";
const MAX_JOBS_PER_CALL = 30;

export function serpApiEnabled(): boolean {
  return Boolean(config.serpApiKey);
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

/** Budget gate: global monthly cap + per-user daily cap, read from the usage ledger. */
export async function canCallSerpApi(userId: string): Promise<{ ok: boolean; reason: string }> {
  if (!serpApiEnabled()) return { ok: false, reason: "not configured" };
  const result = await query<{ month_used: number; user_today: number }>(
    `SELECT
       count(*) FILTER (WHERE month_bucket = $2)::int AS month_used,
       count(*) FILTER (WHERE user_id = $1 AND created_at >= date_trunc('day', NOW()))::int AS user_today
     FROM web_search_api_usage WHERE provider = 'serpapi'`,
    [userId, monthBucket()]
  );
  const monthUsed = Number(result.rows[0]?.month_used ?? 0);
  const userToday = Number(result.rows[0]?.user_today ?? 0);
  if (monthUsed >= MONTHLY_CAP) return { ok: false, reason: "monthly cap reached" };
  if (userToday >= PER_USER_PER_DAY) return { ok: false, reason: "daily cap reached" };
  return { ok: true, reason: "ok" };
}

/** AI plans one combined-profile Google Jobs query; falls back to a built query. */
async function planQuery(
  userId: string,
  profile: RoleProfile,
  profileFacts: string
): Promise<{ q: string; location: string }> {
  const fallback = {
    q: [profile.targetRole, ...(profile.keywords ?? []).slice(0, 4)].filter(Boolean).join(" ").trim(),
    location: (profile.preferredStates?.[0] || profile.targetLocation || "United States").trim()
  };
  if (!fallback.q) fallback.q = "software engineer";
  try {
    const reply = await withFairAiSlot(userId, () =>
      aiChatJson([
        {
          role: "system",
          content:
            "Plan ONE Google Jobs search for a US job seeker. Return ONLY minified JSON " +
            '{"q":string,"location":string}. q = target role + a few top skills (plain words, no ' +
            "boolean operators, under 80 chars). location = a US state name, \"United States\", or " +
            '"Remote". Do not invent skills the candidate does not have.'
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
    const parsed = safeJson<{ q?: string; location?: string }>(reply);
    const q = typeof parsed?.q === "string" && parsed.q.trim() ? parsed.q.trim().slice(0, 120) : fallback.q;
    const location =
      typeof parsed?.location === "string" && parsed.location.trim()
        ? parsed.location.trim().slice(0, 80)
        : fallback.location;
    return { q, location };
  } catch {
    return fallback;
  }
}

type SerpJob = {
  title?: string;
  company_name?: string;
  location?: string;
  description?: string;
  apply_options?: Array<{ link?: string }>;
  share_link?: string;
};

/** Map SerpApi google_jobs results to listings; prefer the real apply URL. */
export function mapSerpJobs(jobs: unknown): CrawledJob[] {
  const list = Array.isArray(jobs) ? (jobs as SerpJob[]) : [];
  return list
    .slice(0, MAX_JOBS_PER_CALL)
    .map((job) => {
      const applyLink = job.apply_options?.find((o) => o && typeof o.link === "string" && o.link)?.link;
      const url = applyLink || job.share_link || "";
      return {
        sourceUrl: "serpapi:google_jobs",
        sourceType: "job_board" as const,
        title: (job.title || "Untitled role").slice(0, 300),
        url,
        company: job.company_name,
        location: job.location,
        provider: "serpapi",
        description: typeof job.description === "string" ? job.description.slice(0, 8000) : undefined
      };
    })
    .filter((job) => Boolean(job.url));
}

async function fetchGoogleJobs(q: string, location: string): Promise<{ jobs: SerpJob[]; status: string }> {
  const params = new URLSearchParams({ engine: "google_jobs", q, api_key: config.serpApiKey });
  if (location && !/^remote$/i.test(location)) params.set("location", location);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(`${SERP_URL}?${params.toString()}`, { signal: controller.signal });
    const data = (await res.json()) as { jobs_results?: SerpJob[]; error?: string };
    if (!res.ok || data.error) return { jobs: [], status: data.error || `http ${res.status}` };
    return { jobs: Array.isArray(data.jobs_results) ? data.jobs_results : [], status: "ok" };
  } finally {
    clearTimeout(timer);
  }
}

async function recordUsage(opts: {
  userId: string;
  profileId?: string;
  query: string;
  status: string;
  rawResults: number;
  error?: string;
}): Promise<void> {
  await query(
    `INSERT INTO web_search_api_usage
       (id, provider, user_id, profile_id, query, status, api_calls, raw_results, error, month_bucket)
     VALUES ($1, 'serpapi', $2, $3, $4, $5, 1, $6, $7, $8)`,
    [
      generateId("usage"),
      opts.userId,
      opts.profileId ?? null,
      opts.query.slice(0, 500),
      opts.status,
      opts.rawResults,
      opts.error ?? null,
      monthBucket()
    ]
  );
}

/**
 * One budgeted SerpApi Google Jobs search for a user: gate on quota, AI-plan the
 * query, fetch, map to listings, and record usage. Every call (success or error)
 * is recorded so the budget stays accurate. Returns mapped jobs for the caller to
 * save as pending (the existing AI review then decides visibility).
 */
export async function runSerpApiForUser(
  userId: string,
  profile: RoleProfile,
  profileFacts: string
): Promise<{ jobs: CrawledJob[]; status: string }> {
  const gate = await canCallSerpApi(userId);
  if (!gate.ok) return { jobs: [], status: `skipped: ${gate.reason}` };

  const { q, location } = await planQuery(userId, profile, profileFacts);
  const queryLabel = `${q} @ ${location}`;
  try {
    const result = await fetchGoogleJobs(q, location);
    const jobs = mapSerpJobs(result.jobs);
    await recordUsage({
      userId,
      profileId: profile.id,
      query: queryLabel,
      status: result.status === "ok" ? "ok" : "error",
      rawResults: result.jobs.length,
      error: result.status === "ok" ? undefined : result.status
    });
    return { jobs, status: result.status };
  } catch (error) {
    await recordUsage({
      userId,
      profileId: profile.id,
      query: queryLabel,
      status: "error",
      rawResults: 0,
      error: error instanceof Error ? error.message : "unknown"
    });
    return { jobs: [], status: "error" };
  }
}
