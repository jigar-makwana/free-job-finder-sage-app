import { config } from "../config.js";
import { query } from "../db/pool.js";
import { recordAppEventSafe } from "./appEvents.js";
import { updateWebSearchConversion } from "./braveDiscovery.js";

/**
 * Retention purge: delete rejected listings the crawl hasn't re-seen for
 * `config.rejectedRetentionDays` days. Rejected rows are a "seen + rejected, don't re-review"
 * cache (the upsert refreshes crawled_at when a job is re-seen), so only STALE ones — whose
 * source posting has expired — are safe to drop without causing re-crawl/re-review churn.
 */
export async function purgeExpiredRejected(): Promise<number> {
  const days = config.rejectedRetentionDays;
  if (days <= 0) return 0;
  const result = await query(
    `DELETE FROM job_board_listings
      WHERE ai_status = 'rejected'
        AND crawled_at < NOW() - make_interval(days => $1)`,
    [days]
  );
  const removed = result.rowCount ?? 0;
  if (removed > 0) {
    void recordAppEventSafe({
      service: "smart-search",
      level: "info",
      event: "smart_search.retention_purge",
      message: `Purged ${removed} expired rejected listing(s) (> ${days}d not re-seen)`,
      metadata: { removed, days }
    });
  }
  return removed;
}

/**
 * Daily matched-jobs retention: delete APPROVED listings whose `crawled_at` ("Found" date)
 * is older than `config.matchedRetentionDays` days, for every user, so the Matched Jobs view
 * stays fresh and the table stays bounded. Deletes the row outright (a later re-crawl will
 * re-find + re-review it). `days <= 0` disables. Returns the number deleted.
 */
export async function purgeOldMatches(days = config.matchedRetentionDays): Promise<number> {
  if (days <= 0) return 0;
  const result = await query(
    `DELETE FROM job_board_listings
      WHERE ai_status = 'approved'
        AND crawled_at < NOW() - make_interval(days => $1)`,
    [days]
  );
  const removed = result.rowCount ?? 0;
  if (removed > 0) {
    void recordAppEventSafe({
      service: "smart-search",
      level: "info",
      event: "smart_search.matched_retention_purge",
      message: `Purged ${removed} matched listing(s) older than ${days}d (by Found date)`,
      metadata: { removed, days }
    });
  }
  return removed;
}

/**
 * Dedicated pre-filter for low-quality sources (Adzuna, LinkedIn). Listings from
 * those sources are saved with `needs_prefilter=true`, and AI review never touches
 * a `needs_prefilter=true` row. This pass vets them BEFORE AI review and AI/GPU
 * time, rejecting the obvious junk:
 *   1. no employer name
 *   2. duplicate — same employer + title as an earlier kept listing
 * Survivors get `needs_prefilter=false` so AI review can pick them up. Deterministic
 * + index-backed, driven by its own dedicated cron (`/api/internal/prefilter/tick`,
 * every 5 min) — independent of the smart-search tick, so it grinds the backlog 24/7.
 *
 * Note: Adzuna pending rows carry no stored description yet, so the duplicate match
 * is employer + title (the strong signal); description-similarity is a future add.
 */
export type PrefilterResult = { noEmployer: number; duplicates: number; passed: number };

export async function runListingPrefilter(userId: string): Promise<PrefilterResult> {
  // 1. Reject listings with no employer name.
  const noEmployer = await query(
    `UPDATE job_board_listings
        SET ai_status='rejected', ai_reason='prefilter: no employer',
            needs_prefilter=false, ai_reviewed_at=NOW()
      WHERE user_id=$1 AND needs_prefilter=true AND ai_status='pending'
        AND (company IS NULL OR btrim(company)='')`,
    [userId]
  );

  // 2. Reject duplicates: same employer + title as an earlier, non-rejected listing.
  //    The earliest such listing has no earlier match, so it is kept.
  const duplicates = await query(
    `UPDATE job_board_listings l
        SET ai_status='rejected', ai_reason='prefilter: duplicate',
            needs_prefilter=false, ai_reviewed_at=NOW()
      WHERE l.user_id=$1 AND l.needs_prefilter=true AND l.ai_status='pending'
        AND l.company IS NOT NULL AND btrim(l.company) <> ''
        AND EXISTS (
          SELECT 1 FROM job_board_listings o
           WHERE o.user_id = l.user_id AND o.id <> l.id
             AND o.ai_status <> 'rejected'
             AND lower(btrim(o.company)) = lower(btrim(l.company))
             AND lower(btrim(o.title))   = lower(btrim(l.title))
             AND (o.crawled_at < l.crawled_at OR (o.crawled_at = l.crawled_at AND o.id < l.id))
        )`,
    [userId]
  );

  // 3. Survivors pass the gate -> AI review can now see them.
  const passed = await query(
    `UPDATE job_board_listings
        SET needs_prefilter=false
      WHERE user_id=$1 AND needs_prefilter=true AND ai_status='pending'`,
    [userId]
  );

  const result: PrefilterResult = {
    noEmployer: noEmployer.rowCount ?? 0,
    duplicates: duplicates.rowCount ?? 0,
    passed: passed.rowCount ?? 0
  };
  if (result.noEmployer + result.duplicates > 0) {
    void recordAppEventSafe({
      userId,
      service: "smart-search",
      level: "info",
      event: "smart_search.prefilter",
      message: `Pre-filter rejected ${result.noEmployer} no-employer + ${result.duplicates} duplicate Adzuna/LinkedIn listing(s)`,
      metadata: result
    });
  }
  return result;
}

/**
 * Collapse duplicate listings to one canonical copy per `(employer, title)` group,
 * across ALL providers, statuses, and LOCATIONS (location is intentionally excluded:
 * adzuna explodes one job across every suburb of a metro — e.g. a single Atlanta role
 * appeared under 62 county-towns — which is spam, not real geographic diversity). Also
 * catches the same job from multiple sources + legacy pre-pre-filter dups. The kept copy
 * prefers approved, then one with a description, then the earliest; the rest get
 * `is_duplicate=true` (hidden from Matched Jobs + skipped by review). Idempotent +
 * reversible (just a flag — the other-location copies are hidden, never deleted).
 */
export async function markDuplicatesForUser(userId: string): Promise<number> {
  const result = await query(
    `WITH ranked AS (
       SELECT id,
              ROW_NUMBER() OVER (
                -- Employer key falls back to the AI-extracted company (ai_company) when the
                -- raw company is blank, so career-page rows with no parsed employer still
                -- de-dup (and merge with their parsed-company twins).
                -- Description fingerprint keeps genuinely-distinct roles apart: a big
                -- company posting one title for many different reqs (e.g. Meta "Data
                -- Scientist" x11) has distinct descriptions, so they stay separate; true
                -- reposts (adzuna with no/identical description) share a fingerprint and
                -- still collapse. No-description rows all hash to the same empty value.
                PARTITION BY user_id,
                             lower(coalesce(nullif(btrim(company), ''), btrim(ai_company))),
                             lower(btrim(title)),
                             md5(left(regexp_replace(lower(coalesce(description, '')), '\\s+', '', 'g'), 500))
                -- Prefer a NON-dismissed copy as canonical: otherwise dismissing one copy
                -- of a duplicated job would hide the whole group (canonical dismissed +
                -- the rest is_duplicate). If every copy is dismissed, the job stays hidden.
                ORDER BY (NOT dismissed) DESC,
                         (ai_status = 'approved') DESC,
                         (description IS NOT NULL AND btrim(description) <> '') DESC,
                         crawled_at ASC, id ASC
              ) AS rn
         FROM job_board_listings
        WHERE user_id = $1 AND ai_status <> 'rejected'
          AND coalesce(nullif(btrim(company), ''), nullif(btrim(ai_company), '')) IS NOT NULL
     )
     UPDATE job_board_listings l
        SET is_duplicate = (r.rn > 1)
       FROM ranked r
      WHERE l.id = r.id AND l.is_duplicate <> (r.rn > 1)`,
    [userId]
  );
  return result.rowCount ?? 0;
}

/** Run the pre-filter + de-dup for every user with listings. Driven by the dedicated
 *  prefilter cron — independent of the smart-search tick. */
export async function runPrefilterForAllUsers(): Promise<
  PrefilterResult & { users: number; deduped: number; conversionUpdated: number; retentionPurged: number }
> {
  const rows = (
    await query<{ user_id: string }>(
      "SELECT DISTINCT user_id FROM job_board_listings WHERE user_id IS NOT NULL"
    )
  ).rows;
  const totals = { users: 0, noEmployer: 0, duplicates: 0, passed: 0, deduped: 0 };
  for (const row of rows) {
    const r = await runListingPrefilter(row.user_id);
    totals.users += 1;
    totals.noEmployer += r.noEmployer;
    totals.duplicates += r.duplicates;
    totals.passed += r.passed;
    totals.deduped += await markDuplicatesForUser(row.user_id);
  }
  // Fill the web-search conversion ledger (Brave search-run -> crawled/reviewed/matched)
  // from the now-current listing outcomes.
  const conversionUpdated = await updateWebSearchConversion();
  // Trim the expired-rejected tail so the rejected cache stays bounded over time.
  const retentionPurged = await purgeExpiredRejected();
  return { ...totals, conversionUpdated, retentionPurged };
}
