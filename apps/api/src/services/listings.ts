import { createHash } from "node:crypto";
import { config } from "../config.js";
import { query } from "../db/pool.js";
import { generateId } from "../lib/ids.js";
import type { CrawledJob } from "../types.js";
import { recordAppEventSafe } from "./appEvents.js";
import {
  blacklistedNormalizedCompanies,
  normalizeCompanyName
} from "./blacklistedCompanies.js";
import { blacklistedBoardKeys, boardIdentity } from "./blacklistedJobBoards.js";

export function stableListingHash(sourceUrl: string, title: string, url: string): string {
  return createHash("sha256").update(`${sourceUrl}::${title}::${url}`).digest("hex");
}

export function normalizeListingUrl(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    const host = url.hostname.replace(/^www\./, "").toLowerCase();

    if (host.endsWith("linkedin.com")) {
      const jobId =
        url.pathname.match(/\/jobs\/view\/(?:[^/?#]*-)?(\d+)(?:[/?#]|$)/)?.[1] ||
        url.searchParams.get("currentJobId");
      if (jobId) return `https://www.linkedin.com/jobs/view/${jobId}`;
    }

    if (host.endsWith("indeed.com")) {
      const jobKey = url.searchParams.get("jk");
      if (jobKey) return `https://www.indeed.com/viewjob?jk=${encodeURIComponent(jobKey)}`;
    }

    if (host.endsWith("glassdoor.com")) {
      const listingId = url.searchParams.get("jl") || url.searchParams.get("jobListingId");
      if (listingId) return `https://www.glassdoor.com/job-listing/${encodeURIComponent(listingId)}.htm`;
    }

    [
      "currentJobId",
      "pageNum",
      "position",
      "refId",
      "trackingId",
      "trk",
      "trkInfo",
      "utm_campaign",
      "utm_content",
      "utm_medium",
      "utm_source",
      "utm_term"
    ].forEach((param) => url.searchParams.delete(param));
    url.hash = "";
    return url.toString();
  } catch {
    return rawUrl;
  }
}

/** Upsert crawled jobs as listings owned by `userId`, deduped by content hash. */
export async function saveListings(userId: string, jobs: CrawledJob[]): Promise<void> {
  const blacklistedCompanies = jobs.length > 0 ? await blacklistedNormalizedCompanies(userId) : new Set<string>();
  const blacklistedBoards = jobs.length > 0 ? await blacklistedBoardKeys(userId) : new Set<string>();

  // Provider flood control: if a provider already holds >= cap pending listings for
  // this user, stop adding more of it so no single source floods the review queue.
  const cap = config.pendingCapPerProvider;
  const overCap = new Set<string>();
  if (cap > 0 && jobs.length > 0) {
    const counts = await query<{ provider: string; c: number }>(
      // Only count reviewable pending toward the cap: duplicates are hidden + never
      // reviewed, so counting them would let dup buildup block real new listings.
      `SELECT COALESCE(NULLIF(provider, ''), 'crawler') AS provider, count(*)::int AS c
         FROM job_board_listings WHERE user_id = $1 AND ai_status = 'pending' AND is_duplicate = FALSE GROUP BY 1`,
      [userId]
    );
    for (const row of counts.rows) {
      if (Number(row.c) >= cap) overCap.add(row.provider);
    }
  }
  const cappedSkips: Record<string, number> = {};

  for (const job of jobs) {
    const provider = job.provider || "crawler";
    if (overCap.has(provider)) {
      cappedSkips[provider] = (cappedSkips[provider] ?? 0) + 1;
      continue;
    }
    const companyKey = normalizeCompanyName(job.company || "");
    if (companyKey && blacklistedCompanies.has(companyKey)) {
      continue;
    }
    // Skip listings from boards the user has blacklisted (don't even enter the pool).
    if (blacklistedBoards.size > 0) {
      const boardKey = boardIdentity(job.provider, job.sourceUrl, job.url).key;
      if (boardKey && blacklistedBoards.has(boardKey)) {
        continue;
      }
    }
    const normalizedUrl = normalizeListingUrl(job.url);
    // Adzuna re-lists the SAME job across dozens of suburbs (identical title/company/description;
    // only the location + URL differ). Hash adzuna on company+title so those collapse to one row via
    // ON CONFLICT instead of multiplying ~60x. Other providers keep the URL-specific hash. Falls back
    // to the URL hash when company is blank (can't form a safe collapse key).
    const hash =
      provider === "adzuna" && companyKey
        ? stableListingHash("adzuna", job.title.trim().toLowerCase(), companyKey)
        : stableListingHash(job.sourceUrl, job.title, normalizedUrl);
    await query(
      `INSERT INTO job_board_listings (
         id, user_id, source_url, source_type, title, url, company, location, provider, hash, crawled_at, description, needs_prefilter
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW(), $11, $12)
       ON CONFLICT (user_id, hash)
       DO UPDATE SET source_url = EXCLUDED.source_url, source_type = EXCLUDED.source_type,
                     title = EXCLUDED.title, url = EXCLUDED.url, company = EXCLUDED.company,
                     location = EXCLUDED.location, provider = EXCLUDED.provider, crawled_at = NOW(),
                     description = COALESCE(NULLIF(EXCLUDED.description, ''), job_board_listings.description)`,
      [
        generateId("listing"),
        userId,
        job.sourceUrl,
        job.sourceType,
        job.title,
        normalizedUrl,
        job.company || "",
        job.location || "",
        provider,
        hash,
        job.description || null,
        // Low-quality sources (Adzuna, LinkedIn) must pass the pre-filter before AI review.
        provider === "adzuna" || /linkedin\.com/i.test(job.sourceUrl)
      ]
    );
  }

  if (Object.keys(cappedSkips).length > 0) {
    void recordAppEventSafe({
      userId,
      service: "smart-search",
      level: "info",
      event: "smart_search.provider_capped",
      message: `Skipped listings from provider(s) already at the ${cap}-pending cap`,
      metadata: { cap, skipped: cappedSkips }
    });
  }
}

function mapListingRow(row: Record<string, unknown>) {
  return {
    id: row.id,
    sourceUrl: row.source_url,
    sourceType: row.source_type,
    title: row.title,
    url: row.url,
    company: row.ai_company || row.company,
    location: row.location,
    provider: row.provider,
    crawledAt: row.crawled_at,
    aiStatus: row.ai_status,
    aiReason: row.ai_reason,
    aiState: row.ai_state,
    aiCompany: row.ai_company,
    aiExplanation: row.ai_explanation ?? null,
    aiDecision: row.ai_decision ?? null,
    immigrationScore: row.ai_immigration_score == null ? null : Number(row.ai_immigration_score),
    requiresCitizenship: Boolean(row.requires_citizenship),
    requiresClearance: Boolean(row.requires_clearance),
    aiReviewedAt: row.ai_reviewed_at
  };
}

export async function listListings(userId: string) {
  const result = await query(
    `SELECT id, source_url, source_type, title, url, company, location, provider, crawled_at,
            ai_status, ai_reason, ai_state, ai_company, ai_explanation, ai_decision, ai_immigration_score,
            requires_citizenship, requires_clearance, ai_reviewed_at
     FROM job_board_listings
     WHERE user_id = $1 AND dismissed = FALSE AND ai_status = 'approved' AND is_duplicate = FALSE
       AND NOT EXISTS (
         SELECT 1 FROM blacklisted_companies b
          WHERE b.user_id = job_board_listings.user_id
            AND b.company_normalized = regexp_replace(
              lower(coalesce(nullif(ai_company, ''), nullif(company, ''), '')),
              '[^a-z0-9]+',
              '',
              'g'
            )
       )
     ORDER BY COALESCE(ai_reviewed_at, crawled_at) DESC, crawled_at DESC
     LIMIT 1000`,
    [userId]
  );
  // Hide listings from blacklisted boards. Done live (not by mutating rows) so
  // un-blacklisting a board immediately brings its matches back.
  const blacklistedBoards = await blacklistedBoardKeys(userId);
  const visible =
    blacklistedBoards.size === 0
      ? result.rows
      : result.rows.filter(
          (row) => !blacklistedBoards.has(boardIdentity(row.provider as string, row.source_url as string, row.url as string).key)
        );
  return visible.map(mapListingRow).slice(0, 500);
}

export async function dismissCompanyListings(
  userId: string,
  companyName: string,
  reason = "blacklisted company"
): Promise<number> {
  const companyKey = normalizeCompanyName(companyName);
  if (!companyKey) return 0;
  const result = await query(
    `UPDATE job_board_listings
        SET dismissed = TRUE,
            ai_status = CASE WHEN ai_status = 'pending' THEN 'rejected' ELSE ai_status END,
            ai_reason = CASE WHEN ai_status = 'pending' THEN $3 ELSE ai_reason END,
            ai_reviewed_at = CASE WHEN ai_status = 'pending' THEN NOW() ELSE ai_reviewed_at END
      WHERE user_id = $1
        AND regexp_replace(
          lower(coalesce(nullif(ai_company, ''), nullif(company, ''), '')),
          '[^a-z0-9]+',
          '',
          'g'
        ) = $2`,
    [userId, companyKey, reason.slice(0, 200)]
  );
  return result.rowCount ?? 0;
}

export async function listAiFilteredListings(userId: string) {
  const result = await query(
    `SELECT id, source_url, source_type, title, url, company, location, provider, crawled_at,
            ai_status, ai_reason, ai_state, ai_company, requires_citizenship,
            requires_clearance, ai_reviewed_at
     FROM job_board_listings
     WHERE user_id = $1 AND dismissed = FALSE AND ai_status = 'rejected'
     ORDER BY COALESCE(ai_reviewed_at, crawled_at) DESC, crawled_at DESC
     LIMIT 500`,
    [userId]
  );
  return result.rows.map(mapListingRow);
}

export async function getListing(userId: string, id: string) {
  const result = await query(
    `SELECT id, source_url, source_type, title, url, company, location, provider, ai_company
     FROM job_board_listings WHERE user_id = $1 AND id = $2 LIMIT 1`,
    [userId, id]
  );
  if (result.rowCount === 0) return null;
  const row = result.rows[0];
  return {
    id: row.id as string,
    sourceUrl: row.source_url as string,
    sourceType: row.source_type as string,
    title: row.title as string,
    url: row.url as string,
    company: (row.ai_company as string) || (row.company as string) || "",
    location: (row.location as string) || "",
    provider: (row.provider as string) || ""
  };
}

/** Archive (hide) a matched job. Dismisses the WHOLE de-dup group (same employer +
 * title), not just the one row the user clicked — otherwise a duplicate copy would be
 * promoted to canonical and the job would "come back" right after being dismissed. For a
 * listing with no employer we can only dismiss that single row. A re-crawl won't resurrect
 * it because saveListings' upsert never clears `dismissed`. */
export async function dismissListing(userId: string, id: string): Promise<boolean> {
  const result = await query(
    `UPDATE job_board_listings t
        SET dismissed = TRUE
       FROM (
         SELECT lower(coalesce(nullif(btrim(company), ''), btrim(ai_company))) AS emp,
                lower(btrim(title)) AS ttl
           FROM job_board_listings WHERE id = $2 AND user_id = $1
       ) src
      WHERE t.user_id = $1
        AND (
          t.id = $2
          OR (
            src.emp IS NOT NULL AND src.emp <> ''
            AND lower(coalesce(nullif(btrim(t.company), ''), btrim(t.ai_company))) = src.emp
            AND lower(btrim(t.title)) = src.ttl
          )
        )`,
    [userId, id]
  );
  return (result.rowCount ?? 0) > 0;
}

/** The archive: listings the user has archived. Shown in its own compact view
 * and not re-surfaced in Matched Jobs. Not filtered by current profiles. */
export async function listArchivedListings(userId: string) {
  const result = await query(
    `SELECT id, source_url, source_type, title, url, company, location, provider, crawled_at,
            ai_status, ai_reason, ai_state, ai_company, ai_decision, ai_immigration_score,
            requires_citizenship, requires_clearance, ai_reviewed_at
     FROM job_board_listings
     WHERE user_id = $1 AND dismissed = TRUE
     ORDER BY crawled_at DESC
     LIMIT 500`,
    [userId]
  );
  return result.rows.map(mapListingRow);
}

/** Restore an archived listing back into the matched view. */
export async function restoreListing(userId: string, id: string): Promise<boolean> {
  const result = await query(
    "UPDATE job_board_listings SET dismissed = FALSE WHERE user_id = $1 AND id = $2",
    [userId, id]
  );
  return (result.rowCount ?? 0) > 0;
}
