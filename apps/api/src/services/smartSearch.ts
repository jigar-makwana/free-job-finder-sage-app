import * as cheerio from "cheerio";
import { query } from "../db/pool.js";
import { config } from "../config.js";
import { aiChatJson, withFairAiSlot } from "../lib/ai.js";
import { generateId } from "../lib/ids.js";
import { isUsOrRemoteLocation } from "../lib/location.js";
import { safeFetch } from "../lib/safeFetch.js";
import type { CrawledJob } from "../types.js";
import { crawlJobSourcesWithService, type AggregatorSearch } from "./crawler.js";
import { runSerpApiForUser, serpApiEnabled } from "./serpApiJobs.js";
import { braveEnabled, runBraveDiscovery } from "./braveDiscovery.js";
import { runListingPrefilter } from "./listingPrefilter.js";
import { recordAppEventSafe, type AppEventLevel } from "./appEvents.js";
import { sourceUrlsForUser, upsertSources } from "./jobSources.js";
import { saveListings } from "./listings.js";
import { deriveSourcesFromProfiles, getProfileById, listProfiles, type RoleProfile } from "./roleProfiles.js";
import { buildUnifiedMemoryContext } from "./unifiedMemory.js";
import { getActiveCriteriaText } from "./smartSearchCriteria.js";
import {
  blacklistedNormalizedCompanies,
  normalizeCompanyName
} from "./blacklistedCompanies.js";

/**
 * Smart Job Search Service (edge-AI agent over the hybrid crawler).
 *
 * Crawled listings land hidden as `ai_status='pending'`. This service, run one
 * user per scheduler tick, (1) asks the AI to expand the profile into extra
 * job-board searches, (2) crawls them into the pending pool, and (3) deep-reviews
 * each pending listing by fetching the posting body and asking the AI for a
 * verdict (US-only; reject citizenship / security-clearance roles; extract
 * company / location / state). Only approved listings surface in Matched Jobs.
 */

const CYCLE_CAP = config.smartSearchCycleCap;
const BODY_CHARS = 9000;
const SEARCH_FIXUPS: Array<[RegExp, string]> = [
  [/\bplatfrom\b/gi, "platform"],
  [/\benginner\b/gi, "engineer"],
  [/\bterrafrom\b/gi, "terraform"]
];

type PendingRow = {
  id: string;
  title: string;
  url: string;
  company: string | null;
  location: string | null;
  source_url: string;
  source_type: string | null;
  provider: string | null;
  description: string | null;
};

/**
 * Final recommendation labels (criteria-1 "decision engine"). They help the user
 * prioritize WHICH matched jobs to act on first; REJECT is reserved for non-matches.
 */
export const JOB_DECISIONS = [
  "APPLY_NOW",
  "APPLY_AFTER_QUICK_SPONSOR_CHECK",
  "CONTACT_RECRUITER_FIRST",
  "SAVE_FOR_LATER",
  "REJECT"
] as const;
export type JobDecision = (typeof JOB_DECISIONS)[number];

type ReviewVerdict = {
  keep: boolean;
  company: string;
  location: string;
  state: string;
  requiresCitizenship: boolean;
  requiresClearance: boolean;
  reason: string;
  explanation: string;
  // Final recommendation + a 0-100 sponsorship/green-card viability estimate (null when
  // the model gives nothing usable, e.g. immigration is irrelevant to the candidate).
  decision: JobDecision;
  immigrationScore: number | null;
};

/** Coerce a model decision string to a valid label, kept coherent with `keep`. */
function normalizeDecision(raw: unknown, keep: boolean): JobDecision {
  const value = String(raw ?? "").toUpperCase().replace(/[\s-]+/g, "_");
  if (!keep) return "REJECT";
  // A kept listing is a match — never label it REJECT even if the model said so.
  if ((JOB_DECISIONS as readonly string[]).includes(value) && value !== "REJECT") {
    return value as JobDecision;
  }
  return "SAVE_FOR_LATER";
}

/** Clamp a model score to an integer 0-100, or null when it isn't a usable number. */
function clampScore(raw: unknown): number | null {
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, Math.round(n)));
}

export type PendingReviewResult = {
  status: "ok" | "no-profile";
  reviewed: number;
  approved: number;
  rejected: number;
};

export type SmartSearchRunResult = {
  status: "ok" | "no-profile";
  expanded: number;
  crawled: number;
  reviewed: number;
  approved: number;
  rejected: number;
};

/** Parse a model JSON reply defensively; returns null on any failure. */
function safeJson<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch {
    // Some models wrap JSON in prose/fences; grab the first {...} or [...] block.
    const match = raw.match(/[{[]\s*[\s\S]*[}\]]/);
    if (!match) return null;
    try {
      return JSON.parse(match[0]) as T;
    } catch {
      return null;
    }
  }
}

/** Ask the AI to expand a profile into a handful of aggregator searches. */
function cleanSearchText(value: string): string {
  return SEARCH_FIXUPS.reduce((text, [pattern, replacement]) => text.replace(pattern, replacement), value)
    .replace(/\s+/g, " ")
    .trim();
}

function compactProfileSearches(profile: RoleProfile): AggregatorSearch[] {
  const targetRole = cleanSearchText(profile.targetRole).slice(0, 120);
  if (!targetRole) return [];
  const location = cleanSearchText(profile.targetLocation || "Remote").slice(0, 80) || "Remote";
  return [{ query: targetRole, location }];
}

function dedupeSearches(searches: AggregatorSearch[], limit = 10): AggregatorSearch[] {
  const seen = new Set<string>();
  const deduped: AggregatorSearch[] = [];
  for (const search of searches) {
    const query = cleanSearchText(search.query || "").slice(0, 120);
    const location = cleanSearchText(search.location || "").slice(0, 80);
    if (!query) continue;
    const key = `${query.toLowerCase()}|${location.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push({ query, location });
    if (deduped.length >= limit) break;
  }
  return deduped;
}

export async function expandSearchesWithAi(
  profile: RoleProfile,
  profileFacts = ""
): Promise<AggregatorSearch[]> {
  const states = profile.preferredStates.filter((s) => s.trim().length > 0);
  const fallback: AggregatorSearch[] = dedupeSearches([
    ...compactProfileSearches(profile),
    {
      query: cleanSearchText([profile.targetRole, ...(profile.keywords ?? []).slice(0, 2)].filter(Boolean).join(" ")),
      location: profile.targetLocation || "Remote"
    }
  ]);

  try {
    const reply = await withFairAiSlot(profile.userId, () =>
      aiChatJson([
        {
          role: "system",
          content:
            "You generate US job-search queries. Return ONLY minified JSON " +
            '{"searches":[{"query":string,"location":string}]}' +
            " with up to 8 entries: one per preferred state (location = the state name) plus one with location " +
            '"Remote". Use the user\'s durable skills/preferences in userProfile (when present) to ' +
            "enrich queries. Keep each query concise (role + key skills). No prose."
        },
        {
          role: "user",
          content: JSON.stringify({
            targetRole: profile.targetRole,
            keywords: profile.keywords,
            preferredStates: states,
            userProfile: profileFacts || undefined
          })
        }
      ])
    );
    const parsed = safeJson<{ searches?: AggregatorSearch[] }>(reply);
    const searches = (parsed?.searches ?? [])
      .filter((s) => s && typeof s.query === "string" && s.query.trim().length > 0)
      .map((s) => ({ query: cleanSearchText(s.query).slice(0, 120), location: cleanSearchText(s.location || "").slice(0, 80) }))
      .slice(0, 8);
    return dedupeSearches([...fallback, ...searches]);
  } catch (error) {
    void recordAppEventSafe({
      userId: profile.userId,
      service: "smart-search",
      level: "warn",
      event: "smart_search.expand_ai_fallback",
      message: "AI search expansion failed; using fallback search",
      metadata: { error: error instanceof Error ? error.message : "unknown" }
    });
    return fallback;
  }
}

/** Fetch a posting's page and return readable body text (following a few redirects). */
async function fetchBodyText(url: string): Promise<string> {
  let current = url;
  for (let hop = 0; hop < 4; hop++) {
    const response = await safeFetch(current, { headers: { "User-Agent": "FreeJobFinderSageBot/1.0" } }, 12_000);
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) break;
      current = new URL(location, current).toString();
      continue;
    }
    if (!response.ok) return "";
    const html = await response.text();
    const $ = cheerio.load(html);
    $("script, style, nav, header, footer").remove();
    return $("body").text().replace(/\s+/g, " ").trim().slice(0, BODY_CHARS);
  }
  return "";
}

/** Ask the AI to vet a single posting against the smart-search rules. */
export async function aiReviewListing(
  userId: string,
  profile: RoleProfile,
  posting: { title: string; company: string; location: string; url: string },
  bodyText: string,
  profileFacts = "",
  // The user's FULL intent across all their profiles. Role-fit is judged against the
  // union, so a multi-target user (e.g. Data Scientist + Data Analyst + ML Engineer) is
  // not rejected for matching a target other than profiles[0].
  allRoles?: { targetRoles: string[]; keywords: string[] },
  // The user's own uploaded filtering criteria (free text). Applied as an EXTRA strict
  // gate on top of the built-in ones. "" when the user has none / has it disabled.
  customCriteria = ""
): Promise<ReviewVerdict | null> {
  const criteria = customCriteria.trim();
  const reply = await withFairAiSlot(userId, () =>
    aiChatJson([
      {
        role: "system",
        content:
          "You are a STRICT job-posting reviewer for a US-based job seeker. Return ONLY minified JSON " +
          '{"keep":boolean,"company":string,"location":string,"state":string,' +
          '"requiresCitizenship":boolean,"requiresClearance":boolean,' +
          '"decision":"APPLY_NOW|APPLY_AFTER_QUICK_SPONSOR_CHECK|CONTACT_RECRUITER_FIRST|SAVE_FOR_LATER|REJECT",' +
          '"immigrationScore":number,"reason":string,"explanation":string}. ' +
          "Apply these gates IN ORDER and set keep=false as soon as ANY fails:\n" +
          "(1) ROLE FIT — THE MOST IMPORTANT GATE. The posting's job function must genuinely match at least " +
          "ONE of the candidate's target roles (targetRoles) or their keywords, judged with userProfile. A " +
          "match against ANY one target role counts. A DIFFERENT profession is NOT a match even if " +
          "it is remote/US and has no clearance requirement. For example, for a software/data/platform/cloud " +
          "engineering candidate, postings like Account Executive, Sales, Business Development, Recruiter, " +
          "Accountant, Nurse, Teacher, Attorney, Marketing, or Customer Success are NOT matches — set " +
          'keep=false with reason "role mismatch". NEVER approve a posting based on location, remoteness, or ' +
          "the absence of citizenship/clearance requirements alone — those do not make an off-target role fit.\n" +
          "(2) LOCATION — keep=false if the role is NOT in the United States (US-remote IS allowed).\n" +
          "(3) keep=false if it requires US citizenship or an active security clearance.\n" +
          "(4) keep=false if it conflicts with a deal-breaker or hard constraint in userProfile.\n" +
          (criteria
            ? "(5) USER CRITERIA — the candidate supplied their own strict filtering rules in " +
              "userCriteria below. Treat them as ADDITIONAL hard gates: set keep=false if the posting " +
              "violates ANY hard-reject rule there, and use them to judge fit. They REFINE but never " +
              "loosen gates (1)-(4). If userCriteria asks for a JSON schema or fields this reviewer does " +
              'not output, IGNORE that — still return ONLY the schema above; put the gist in "reason".\n'
            : "") +
          "Preferred states are a SOFT preference only — do NOT reject solely because the state is not preferred. " +
          "decision = the final recommendation. If keep=false, decision MUST be REJECT. If keep=true choose: " +
          "APPLY_NOW (strong technical fit, senior enough, comp acceptable, NO sponsorship/visa blockers detected); " +
          "APPLY_AFTER_QUICK_SPONSOR_CHECK (strong fit but sponsorship/visa support is unknown from the text); " +
          "CONTACT_RECRUITER_FIRST (immigration wording is ambiguous OR the employer is a staffing/vendor/recruiter); " +
          "SAVE_FOR_LATER (a real match but not a top one — weaker fit or lower priority). " +
          "immigrationScore = integer 0-100 estimating visa-sponsorship / green-card viability from the posting + " +
          "userProfile + userCriteria: 100 = clearly sponsors or strong GC support; ~50 = unknown / not stated; " +
          "0 = explicitly no sponsorship. If immigration is irrelevant to this candidate, return 50. Use ONLY what " +
          "the text states — do NOT assume sponsorship just because the company is large. " +
          "explanation = ONE concise sentence (why this role genuinely fits, the biggest gap, one resume tip), " +
          "grounded in userProfile; empty string if keep=false. " +
          'state = the 2-letter US state code, or "Remote", or "" if unknown. ' +
          'reason = a short phrase (e.g. "role mismatch", "requires clearance", "not US", "US remote match", "violates user criteria").'
      },
      {
        role: "user",
        content: JSON.stringify({
          targetRoles: allRoles?.targetRoles ?? [profile.targetRole],
          keywords: allRoles?.keywords ?? (profile.keywords ?? []),
          preferredStates: profile.preferredStates,
          userProfile: profileFacts || undefined,
          userCriteria: criteria || undefined,
          posting: { title: posting.title, company: posting.company, location: posting.location },
          descriptionExcerpt: bodyText.slice(0, BODY_CHARS)
        })
      }
    ])
  );
  const parsed = safeJson<Partial<ReviewVerdict>>(reply);
  if (!parsed || typeof parsed.keep !== "boolean") return null;
  return {
    keep: parsed.keep,
    company: String(parsed.company ?? posting.company ?? ""),
    location: String(parsed.location ?? posting.location ?? ""),
    state: String(parsed.state ?? ""),
    requiresCitizenship: Boolean(parsed.requiresCitizenship),
    requiresClearance: Boolean(parsed.requiresClearance),
    reason: String(parsed.reason ?? "").slice(0, 200),
    explanation: String(parsed.explanation ?? "").slice(0, 500),
    decision: normalizeDecision(parsed.decision, parsed.keep),
    immigrationScore: clampScore(parsed.immigrationScore)
  };
}

async function markRejected(id: string, userId: string, reason: string, extra?: Partial<ReviewVerdict>): Promise<void> {
  await query(
    `UPDATE job_board_listings
       SET ai_status='rejected', ai_reason=$3, ai_state=$4, ai_company=$5,
           requires_citizenship=$6, requires_clearance=$7,
           ai_decision='REJECT', ai_immigration_score=$8, ai_reviewed_at=NOW()
     WHERE id=$1 AND user_id=$2`,
    [
      id,
      userId,
      reason.slice(0, 200),
      extra?.state ?? null,
      extra?.company ?? null,
      Boolean(extra?.requiresCitizenship),
      Boolean(extra?.requiresClearance),
      extra?.immigrationScore ?? null
    ]
  );
}

async function resolveReviewProfile(
  userId: string,
  options?: { profile?: RoleProfile; profileId?: string }
): Promise<RoleProfile | null> {
  if (options?.profile) return options.profile;
  if (options?.profileId) {
    return getProfileById(userId, options.profileId);
  }
  const profiles = await listProfiles(userId);
  return profiles[0] ?? null;
}

/**
 * The exact pending-review selection query — extracted so the integration self-check
 * runs the IDENTICAL SQL the tick uses (no drift). A column/CTE mismatch (e.g. the
 * 2026-06-07 `description`-missing-from-CTE regression) fails here, which is what the
 * self-check exercises.
 */
export async function selectPendingForReview(userId: string, limit: number): Promise<PendingRow[]> {
  const result = await query<PendingRow>(
    `WITH pending AS (
       SELECT id, title, url, company, location, source_url, source_type, provider, description, crawled_at,
              ROW_NUMBER() OVER (
                PARTITION BY
                  CASE
                    WHEN source_url ILIKE '%linkedin.com%' THEN 'linkedin'
                    WHEN source_url ILIKE '%indeed.com%' THEN 'indeed'
                    WHEN source_url ILIKE '%glassdoor.com%' THEN 'glassdoor'
                    WHEN source_url LIKE 'adzuna:%' THEN 'adzuna'
                    WHEN source_url LIKE 'remotive:%' THEN 'remotive'
                    WHEN source_url LIKE 'arbeitnow:%' THEN 'arbeitnow'
                    WHEN source_url LIKE 'jobicy:%' THEN 'jobicy'
                    WHEN source_type = 'career_page' THEN source_url
                    ELSE COALESCE(NULLIF(provider, ''), source_url)
                  END
                ORDER BY ai_reviewed_at ASC NULLS FIRST, crawled_at ASC
              ) AS provider_rank
         FROM job_board_listings
        WHERE user_id=$1 AND ai_status='pending' AND needs_prefilter=false AND is_duplicate=false
      )
      SELECT id, title, url, company, location, source_url, source_type, provider, description
        FROM pending
       ORDER BY provider_rank ASC, crawled_at ASC
       LIMIT $2`,
    [userId, limit]
  );
  return result.rows;
}

/**
 * Integration self-check: runs the real tick SQL (review selection + the pre-filter
 * updates) against the LIVE schema with a no-op scope — a non-existent user + LIMIT 0.
 * Postgres validates every column / CTE reference at parse time, so a regression like
 * the `description`-missing-from-CTE bug (which silently stalled the tick ~15.7h on
 * 2026-06-07) fails here loudly instead. Run at API startup + on demand via
 * `POST /api/internal/smart-search/selfcheck`.
 */
const TICK_SELFCHECK_USER = "__tick_selfcheck_no_such_user__";
export async function tickSelfCheck(): Promise<{ ok: boolean; checks: string[]; error?: string }> {
  const checks: string[] = [];
  try {
    await selectPendingForReview(TICK_SELFCHECK_USER, 0);
    checks.push("review_select");
    // No rows match a non-existent user, but the 3 pre-filter UPDATEs are still parsed
    // + planned against the schema, so a column regression there is caught too.
    await runListingPrefilter(TICK_SELFCHECK_USER);
    checks.push("prefilter");
    return { ok: true, checks };
  } catch (error) {
    return { ok: false, checks, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function reviewPendingListingsForUser(
  userId: string,
  options?: { profile?: RoleProfile; profileId?: string; profileFacts?: string; customCriteria?: string }
): Promise<PendingReviewResult> {
  const profile = await resolveReviewProfile(userId, options);
  if (!profile) {
    return { status: "no-profile", reviewed: 0, approved: 0, rejected: 0 };
  }

  // The user's own uploaded filtering rules, applied as extra strict gates during review.
  const customCriteria = options?.customCriteria ?? (await getActiveCriteriaText(userId));

  // Judge role-fit against the user's FULL intent (union of every profile's target role
  // + keywords), not just profiles[0] — otherwise a multi-target user (e.g. Data Scientist
  // + Data Analyst + ML Engineer) gets their non-primary targets wrongly rejected.
  const allProfiles = options?.profile ? [options.profile] : await listProfiles(userId);
  const allRoles = {
    targetRoles: [...new Set(allProfiles.map((p) => cleanSearchText(p.targetRole)).filter(Boolean))],
    keywords: [...new Set(allProfiles.flatMap((p) => p.keywords ?? []).filter(Boolean))]
  };

  // Durable user-profile facts (deal-breakers, skills, prefs) + relevant semantic
  // memory shape every verdict; computed once per cycle, not per posting.
  const profileFacts =
    options?.profileFacts ??
    (
      await buildUnifiedMemoryContext(userId, "smart_search", {
        query: `${profile.targetRole} ${(profile.keywords ?? []).join(" ")}`.trim()
      })
    ).contextText;

  const pending = await selectPendingForReview(userId, CYCLE_CAP);

  let reviewed = 0;
  let approved = 0;
  let rejected = 0;
  const blacklistedCompanies = await blacklistedNormalizedCompanies(userId);

  for (const row of pending) {
    reviewed++;
    const posting = {
      title: row.title,
      company: row.company ?? "",
      location: row.location ?? "",
      url: row.url
    };

    const companyKey = normalizeCompanyName(posting.company);
    if (companyKey && blacklistedCompanies.has(companyKey)) {
      await markRejected(row.id, userId, "blacklisted company", { company: posting.company });
      rejected++;
      continue;
    }

    // Cheap pre-filter: an obviously non-US location is rejected without spending AI/GPU.
    if (posting.location && !isUsOrRemoteLocation(posting.location)) {
      await markRejected(row.id, userId, "non-US location");
      rejected++;
      continue;
    }

    // Prefer a pre-fetched body (e.g. SerpApi's rich description) over re-fetching
    // a possibly-gated apply URL.
    let bodyText = (row.description ?? "").trim();
    if (!bodyText) {
      try {
        bodyText = await fetchBodyText(row.url);
      } catch {
        bodyText = "";
      }
    }

    let verdict: ReviewVerdict | null = null;
    try {
      verdict = await aiReviewListing(userId, profile, posting, bodyText, profileFacts, allRoles, customCriteria);
    } catch (error) {
      void recordAppEventSafe({
        userId,
        service: "smart-search",
        level: "error",
        event: "smart_search.review_ai_error",
        message: "AI listing review failed; listing deferred",
        metadata: {
          listingId: row.id,
          sourceUrl: row.source_url,
          error: error instanceof Error ? error.message : "unknown"
        }
      });
      verdict = null;
    }

    if (!verdict) {
      // Review failed (AI/parse error) - defer: keep pending but stamp reviewed_at
      // so round-robin de-prioritizes it and retries on a later cycle.
      void recordAppEventSafe({
        userId,
        service: "smart-search",
        level: "warn",
        event: "smart_search.review_deferred",
        message: "AI listing review returned no usable verdict; listing deferred",
        metadata: { listingId: row.id, sourceUrl: row.source_url }
      });
      await query("UPDATE job_board_listings SET ai_reviewed_at=NOW() WHERE id=$1 AND user_id=$2", [row.id, userId]);
      continue;
    }

    if (verdict.keep && !verdict.requiresCitizenship && !verdict.requiresClearance) {
      await query(
        `UPDATE job_board_listings
           SET ai_status='approved', ai_reason=$3, ai_state=$4, ai_company=$5,
               requires_citizenship=FALSE, requires_clearance=FALSE,
               description=$6, ai_explanation=$7, ai_decision=$8, ai_immigration_score=$9,
               ai_reviewed_at=NOW(), cleanup_reviewed_at=NOW()
         WHERE id=$1 AND user_id=$2`,
        [
          row.id,
          userId,
          verdict.reason || "approved",
          verdict.state || null,
          verdict.company || null,
          bodyText || null,
          verdict.explanation || null,
          verdict.decision,
          verdict.immigrationScore
        ]
      );
      approved++;
    } else {
      const reason = verdict.requiresClearance
        ? "requires security clearance"
        : verdict.requiresCitizenship
          ? "requires US citizenship"
          : verdict.reason || "not a match";
      await markRejected(row.id, userId, reason, verdict);
      rejected++;
    }
  }

  return { status: "ok", reviewed, approved, rejected };
}

export type CleanupResult = { checked: number; removed: number };

/**
 * Post-match cleanup pass. Re-reviews already-approved listings that have NOT yet been
 * cleanup-checked (cleanup_reviewed_at IS NULL) against the user's FULL profile set + memory,
 * and un-approves off-target matches that slipped through the original review (e.g. an
 * Administrative Assistant / Safety Engineer / Payroll Coordinator for a platform engineer).
 * Bounded per call (config.cleanupReviewCap); drains the legacy backlog over a few ticks then
 * idles (fresh strict-approvals are pre-marked clean at approve time). Runs right after the
 * user's match cycle.
 */
export async function cleanupApprovedForUser(
  userId: string,
  options?: { profileFacts?: string; customCriteria?: string }
): Promise<CleanupResult> {
  const cap = config.cleanupReviewCap;
  if (cap <= 0) return { checked: 0, removed: 0 };
  const profile = await resolveReviewProfile(userId);
  if (!profile) return { checked: 0, removed: 0 };

  const customCriteria = options?.customCriteria ?? (await getActiveCriteriaText(userId));

  const allProfiles = await listProfiles(userId);
  const allRoles = {
    targetRoles: [...new Set(allProfiles.map((p) => cleanSearchText(p.targetRole)).filter(Boolean))],
    keywords: [...new Set(allProfiles.flatMap((p) => p.keywords ?? []).filter(Boolean))]
  };
  const profileFacts =
    options?.profileFacts ??
    (
      await buildUnifiedMemoryContext(userId, "smart_search", {
        query: `${profile.targetRole} ${(profile.keywords ?? []).join(" ")}`.trim()
      })
    ).contextText;

  const rows = (
    await query<{
      id: string;
      title: string;
      url: string;
      company: string | null;
      location: string | null;
      description: string | null;
    }>(
      `SELECT id, title, url, company, location, description
         FROM job_board_listings
        WHERE user_id=$1 AND ai_status='approved' AND is_duplicate=false AND cleanup_reviewed_at IS NULL
        ORDER BY ai_reviewed_at ASC NULLS FIRST
        LIMIT $2`,
      [userId, cap]
    )
  ).rows;

  let removed = 0;
  for (const row of rows) {
    const posting = { title: row.title, company: row.company ?? "", location: row.location ?? "", url: row.url };
    let verdict: ReviewVerdict | null = null;
    try {
      verdict = await aiReviewListing(
        userId,
        profile,
        posting,
        (row.description ?? "").trim(),
        profileFacts,
        allRoles,
        customCriteria
      );
    } catch {
      verdict = null;
    }
    // AI unavailable -> leave cleanup_reviewed_at NULL so it is retried next tick (never
    // drop a match because the AI hiccupped).
    if (!verdict) continue;
    if (verdict.keep === false) {
      await query(
        `UPDATE job_board_listings
            SET ai_status='rejected', ai_reason=$2, ai_decision='REJECT',
                ai_reviewed_at=NOW(), cleanup_reviewed_at=NOW()
          WHERE id=$1`,
        [row.id, `cleanup: ${verdict.reason || "role mismatch"}`]
      );
      removed += 1;
    } else {
      // Still a match — refresh the decision label + immigration score from this re-review.
      await query(
        `UPDATE job_board_listings
            SET ai_decision=$2, ai_immigration_score=$3, cleanup_reviewed_at=NOW()
          WHERE id=$1`,
        [row.id, verdict.decision, verdict.immigrationScore]
      );
    }
  }
  if (removed > 0) {
    void recordAppEventSafe({
      userId,
      service: "smart-search",
      level: "info",
      event: "smart_search.cleanup",
      message: `Post-match cleanup un-approved ${removed} off-target listing(s)`,
      metadata: { checked: rows.length, removed }
    });
  }
  return { checked: rows.length, removed };
}

/** Run one smart-search cycle for a single user. */
export async function runSmartSearchForUser(userId: string): Promise<{
  status: "ok" | "no-profile";
  expanded: number;
  crawled: number;
  reviewed: number;
  approved: number;
  rejected: number;
}> {
  const startedAt = new Date();
  const profiles = await listProfiles(userId);
  const profile = profiles[0] ?? null;
  if (!profile) {
    const result = { status: "no-profile" as const, expanded: 0, crawled: 0, reviewed: 0, approved: 0, rejected: 0 };
    await recordSmartSearchRun(userId, result, startedAt);
    return result;
  }

  // Durable profile facts + semantic memory feed both expansion and review (once).
  const profileFacts = (
    await buildUnifiedMemoryContext(userId, "smart_search", {
      query: `${profile.targetRole} ${(profile.keywords ?? []).join(" ")}`.trim()
    })
  ).contextText;

  // The user's uploaded filtering criteria, fetched once and applied across review + cleanup.
  const customCriteria = await getActiveCriteriaText(userId);

  // 1. Single pipeline: seed sources from profiles if the user has none, then crawl
  // those sources (career pages + board searches) AND AI-expanded aggregator searches
  // into the pending pool. This subsumes the old scheduled crawler-cron.
  let urls = await sourceUrlsForUser(userId, 60);
  if (urls.length === 0) {
    const derived = deriveSourcesFromProfiles(profiles);
    if (derived.length > 0) {
      await upsertSources(
        userId,
        derived.map((item) => ({
          url: item.url,
          sourceType: item.sourceType,
          label: item.label,
          actorId: "system"
        }))
      );
      urls = await sourceUrlsForUser(userId, 60);
    }
  }

  // Brave web discovery (budgeted): one search per saved profile per day, with a
  // global monthly cap. It surfaces career/ATS pages and joins their URLs into
  // this run's crawl, so the crawled jobs go through normal AI review.
  if (braveEnabled()) {
    const discoveredUrls = new Set(urls);
    for (const discoveryProfile of profiles) {
      try {
        const brave = await runBraveDiscovery(
          userId,
          discoveryProfile,
          discoveryProfile.id === profile.id ? profileFacts : ""
        );
        for (const url of brave.urls) discoveredUrls.add(url);
      } catch {
        // discovery failure must never fail the smart-search run
      }
    }
    urls = [...discoveredUrls];
  }

  const profileSearches = profiles.flatMap(compactProfileSearches);
  const searches = dedupeSearches([...profileSearches, ...(await expandSearchesWithAi(profile, profileFacts))], 10);
  let crawled = 0;
  if (urls.length > 0 || searches.length > 0) {
    try {
      const jobs: CrawledJob[] = await crawlJobSourcesWithService(urls, searches, userId);
      await saveListings(userId, jobs); // new rows default to ai_status='pending'
      crawled = jobs.length;
    } catch (error) {
      void recordAppEventSafe({
        userId,
        service: "smart-search",
        level: "error",
        event: "smart_search.crawl_unavailable",
        message: "Smart search crawl step failed; reviewing existing pending listings",
        metadata: { error: error instanceof Error ? error.message : "unknown" }
      });
      // crawler unavailable - still review whatever is already pending
    }
  }

  // Budgeted SerpApi Google Jobs -> pending pool (reviewed below). Recovers
  // Indeed/LinkedIn/Glassdoor coverage via Google Jobs; gated by daily/monthly caps.
  if (serpApiEnabled()) {
    try {
      const serp = await runSerpApiForUser(userId, profile, profileFacts);
      if (serp.jobs.length > 0) {
        await saveListings(userId, serp.jobs);
        crawled += serp.jobs.length;
      }
    } catch {
      // provider failure must never fail the smart-search run
    }
  }

  // The Adzuna/LinkedIn pre-filter runs in its own dedicated cron
  // (/api/internal/prefilter/tick); AI review here only reads needs_prefilter=false.
  const review = await reviewPendingListingsForUser(userId, { profile, profileFacts, customCriteria });

  // Right after matching: re-review already-approved listings against the user's full
  // profile set + memory, un-approving off-target matches that slipped through.
  try {
    await cleanupApprovedForUser(userId, { profileFacts, customCriteria });
  } catch {
    // cleanup failure must never fail the smart-search run
  }

  const result = {
    status: "ok",
    expanded: searches.length,
    crawled,
    reviewed: review.reviewed,
    approved: review.approved,
    rejected: review.rejected
  } as const;
  await recordSmartSearchRun(userId, result, startedAt);
  return result;
}

async function recordSmartSearchRun(
  userId: string,
  result: SmartSearchRunResult,
  startedAt: Date,
  error?: string
): Promise<void> {
  const finishedAt = new Date();
  try {
    await query(
      `INSERT INTO smart_search_runs (
         id, user_id, status, expanded, crawled, reviewed, approved, rejected,
         started_at, finished_at, duration_ms, error
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        generateId("smart_run"),
        userId,
        result.status,
        result.expanded,
        result.crawled,
        result.reviewed,
        result.approved,
        result.rejected,
        startedAt,
        finishedAt,
        finishedAt.getTime() - startedAt.getTime(),
        error ?? null
      ]
    );
    void recordAppEventSafe({
      userId,
      service: "smart-search",
      level: smartSearchLevel(result, error),
      event: "smart_search.run.recorded",
      message: `Smart search ${result.status}: ${result.reviewed} reviewed, ${result.approved} approved`,
      metadata: {
        status: result.status,
        expanded: result.expanded,
        crawled: result.crawled,
        reviewed: result.reviewed,
        approved: result.approved,
        rejected: result.rejected,
        durationMs: finishedAt.getTime() - startedAt.getTime(),
        error
      }
    });
  } catch (recordError) {
    console.warn(
      "Smart search run record failed:",
      recordError instanceof Error ? recordError.message : recordError
    );
  }
}

function smartSearchLevel(result: SmartSearchRunResult, error?: string): AppEventLevel {
  if (error) return "error";
  if (result.status === "no-profile") return "warn";
  return "info";
}

/**
 * Every user that has at least one role profile. The scheduler processes them
 * ALL each tick (crawl + review) so no user is starved by round-robin — each
 * `runSmartSearchForUser` crawls via aggregators (no job_sources needed) and
 * reviews that user's pending pool, so review can never fall permanently behind
 * crawling for a given user. Ordered oldest-review-first so the most-stale users
 * are refreshed before any per-tick time pressure.
 */
export async function listSmartSearchUsers(): Promise<string[]> {
  const result = await query<{ user_id: string }>(
    // Skip disabled users entirely: no crawl, no AI review, no SerpApi/Brave credits
    // are spent on them. Disabling a user is the way to pause all their background work.
    `SELECT p.user_id,
            (SELECT MAX(l.ai_reviewed_at) FROM job_board_listings l WHERE l.user_id = p.user_id) AS last_review
       FROM role_profiles p
       JOIN users u ON u.id = p.user_id
      WHERE u.disabled_at IS NULL
      GROUP BY p.user_id
      ORDER BY last_review ASC NULLS FIRST`
  );
  return result.rows.map((row) => row.user_id);
}

/** Pick the next user to process (round-robin by oldest review activity). */
export async function pickNextSmartSearchUser(): Promise<string | null> {
  const result = await query<{ user_id: string }>(
    `SELECT p.user_id,
            (SELECT MAX(l.ai_reviewed_at) FROM job_board_listings l WHERE l.user_id = p.user_id) AS last_review
       FROM role_profiles p
      GROUP BY p.user_id
      ORDER BY last_review ASC NULLS FIRST
      LIMIT 1`
  );
  return result.rows[0]?.user_id ?? null;
}
