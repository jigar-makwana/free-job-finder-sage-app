import * as cheerio from "cheerio";
import { config } from "../config.js";
import { query } from "../db/pool.js";
import { aiChatJson } from "../lib/ai.js";
import type { LocalAiBackend } from "../lib/localAi.js";
import { safeFetch } from "../lib/safeFetch.js";
import type { CrawledJob, CrawlStatus, CrawlTrigger, OpportunityPayload } from "../types.js";
import { recordRun } from "./crawlerRuns.js";
import { saveListings } from "./listings.js";
import {
  deriveSourcesFromProfiles,
  getProfileById,
  listAllProfiles,
  listProfiles,
  jobMatchesProfiles,
  type RoleProfile
} from "./roleProfiles.js";
import { sourceUrlsForUser, upsertSources } from "./jobSources.js";
import { recordAppEventSafe } from "./appEvents.js";

const ROLE_KEYWORDS =
  /(engineer|developer|manager|analyst|scientist|designer|architect|specialist|lead|intern)/i;

export type AggregatorSearch = { query: string; location?: string };

function crawlerUserSuffix(displayName: string, userId: string): string {
  const slug = (displayName || userId)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 50);
  return slug || userId.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 50) || "user";
}

async function crawlerServiceUrlForUser(userId?: string): Promise<string> {
  const template = config.userCrawlerServiceUrlTemplate.trim();
  if (!template || !userId) {
    return config.crawlerServiceUrl;
  }
  const result = await query<{ display_name: string }>(
    "SELECT display_name FROM users WHERE id = $1 LIMIT 1",
    [userId]
  );
  const suffix = crawlerUserSuffix(result.rows[0]?.display_name ?? "", userId);
  return template.replaceAll("{userSuffix}", suffix).replaceAll("{userId}", encodeURIComponent(userId));
}

/** Ask the crawler microservice to fetch listings for a batch of URLs, plus run
 * aggregator (Adzuna/Remotive) searches derived from the user's role profiles. */
export async function crawlJobSourcesWithService(
  urls: string[],
  searches: AggregatorSearch[] = [],
  userId?: string
): Promise<CrawledJob[]> {
  const crawlerServiceUrl = await crawlerServiceUrlForUser(userId);
  const response = await fetch(`${crawlerServiceUrl}/crawl`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ urls, searches })
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Crawler request failed: ${response.status} ${text}`);
  }
  const payload = (await response.json()) as {
    jobs?: CrawledJob[];
    errors?: Array<{ url?: string; search?: string; provider?: string; error?: string }>;
    providerStatus?: Record<string, string>;
  };
  if (payload.errors?.length) {
    void recordAppEventSafe({
      userId,
      service: "job-crawler",
      level: "error",
      event: "crawler.partial_source_failures",
      message: `Crawler skipped ${payload.errors.length} source/search item(s) that returned no jobs`,
      metadata: {
        errors: payload.errors.slice(0, 20),
        providerStatus: payload.providerStatus ?? {}
      }
    });
  }
  return Array.isArray(payload.jobs) ? payload.jobs : [];
}

export async function extractOpportunitiesWithLocalAi(
  fileName: string,
  content: string,
  localBackend?: LocalAiBackend
): Promise<OpportunityPayload[]> {
  const reply = await aiChatJson([
    {
      role: "system",
      content:
        "You convert user file content into a JSON object with one key: opportunities. " +
        "opportunities must be an array of objects with keys: company,title,status,priority,jobUrl,location,nextAction,nextActionDue,decisionNotes,responseDate. " +
        "Use status='Saved' and priority='Medium' when missing. Return only valid minified JSON."
    },
    { role: "user", content: `File name: ${fileName}\nContent:\n${content.slice(0, 15000)}` }
  ], undefined, localBackend);
  const parsed = JSON.parse(reply) as { opportunities?: OpportunityPayload[] };
  const opportunities = Array.isArray(parsed.opportunities) ? parsed.opportunities : [];
  return opportunities.filter((item) => item.company && item.title);
}

export type ExtractedJobSources = { urls: string[]; companies: string[] };

/**
 * Use the local model to pull job sources from arbitrary file text: absolute
 * URLs that are present, plus employer/company names mentioned (so the import
 * can synthesize job-board search URLs for companies that have no URL).
 */
export async function extractJobSourcesWithLocalAi(
  fileName: string,
  content: string,
  localBackend?: LocalAiBackend
): Promise<ExtractedJobSources> {
  const reply = await aiChatJson([
    {
      role: "system",
      content:
        "You extract job sources from user-provided files. Return only valid minified JSON with two keys: urls and companies. " +
        "urls is an array of absolute URLs present in the content (career pages, job board searches, or ATS listings). " +
        "companies is an array of distinct employer/company names mentioned. " +
        "Do not invent URLs and do not include explanations."
    },
    // Keep the window small so generation stays fast: literal URLs are already
    // captured by the caller's regex scan; this pass mainly adds company names.
    { role: "user", content: `File name: ${fileName}\nContent:\n${content.slice(0, 8000)}` }
  ], undefined, localBackend);

  const parsed = JSON.parse(reply) as { urls?: unknown; companies?: unknown };
  const urls = Array.isArray(parsed.urls)
    ? Array.from(
        new Set(
          parsed.urls
            .filter((item): item is string => typeof item === "string")
            .map((item) => item.trim())
            .filter((item) => /^https?:\/\//i.test(item))
        )
      )
    : [];
  const companies = Array.isArray(parsed.companies)
    ? Array.from(
        new Set(
          parsed.companies
            .filter((item): item is string => typeof item === "string")
            .map((item) => item.trim())
            .filter((item) => item.length > 1 && item.length <= 120)
        )
      )
    : [];

  return { urls, companies };
}

/** Lightweight in-process scrape used by Job Finder. */
export async function extractRolesFromCareerPage(url: string) {
  let response: Response;
  try {
    response = await safeFetch(url, {}, 10_000);
  } catch (error) {
    throw new Error(
      `Could not fetch ${url}: ${error instanceof Error ? error.message : "timeout or network error"}`
    );
  }
  if (!response.ok) {
    throw new Error(`Could not fetch ${url}: ${response.status}`);
  }

  const $ = cheerio.load(await response.text());
  const candidates: Array<{ title: string; url: string; location?: string }> = [];
  const seen = new Set<string>();

  const selectors = [
    "a[href*='job']",
    "a[href*='career']",
    "a[href*='position']",
    "a[href*='opening']",
    "[data-job-title] a",
    "a"
  ];

  for (const selector of selectors) {
    $(selector).each((_idx, el) => {
      const link = $(el).attr("href") || "";
      const title = $(el).text().trim().replace(/\s+/g, " ");
      if (!title || title.length < 3 || !ROLE_KEYWORDS.test(title)) return;
      const absoluteUrl = link.startsWith("http") ? link : new URL(link || "", url).toString();
      const key = `${title}::${absoluteUrl}`;
      if (seen.has(key)) return;
      seen.add(key);
      candidates.push({ title, url: absoluteUrl });
    });
  }

  return candidates.slice(0, 100);
}

function deriveStatus(successfulSources: number, failedSources: number): CrawlStatus {
  if (successfulSources === 0) return "failed";
  return failedSources > 0 ? "partial" : "success";
}

type CrawlOptions = {
  trigger: CrawlTrigger;
  profileId?: string;
  maxSources?: number;
  // When provided, crawl exactly these URLs (used for single-source crawl),
  // bypassing profile scoping and source seeding.
  restrictUrls?: string[];
};

/**
 * Crawl a user's job sources (seeding from role profiles if none exist yet) and
 * persist the resulting listings. Records a run regardless of outcome.
 */
export async function runUserCrawl(userId: string, options: CrawlOptions) {
  const startedAt = new Date();
  const maxSources = options.maxSources ?? 40;

  try {
    let urls: string[];
    let profiles: RoleProfile[];
    if (options.restrictUrls && options.restrictUrls.length > 0) {
      urls = Array.from(new Set(options.restrictUrls));
      profiles = await listUserProfiles(userId);
    } else {
      if (options.profileId) {
        const profile = await getProfileById(userId, options.profileId);
        if (!profile) {
          throw new Error("PROFILE_NOT_FOUND");
        }
        profiles = [profile];
      } else {
        profiles = await listUserProfiles(userId);
      }

      urls = await sourceUrlsForUser(userId, maxSources);

      if (urls.length === 0) {
        await seedSourcesFromProfiles(userId, options.profileId);
        urls = await sourceUrlsForUser(userId, maxSources);
      }
    }

    if (profiles.length === 0) {
      const finishedAt = new Date();
      await recordRun({
        userId,
        trigger: options.trigger,
        status: "skipped",
        totalSources: urls.length,
        successfulSources: 0,
        failedSources: urls.length,
        totalJobs: 0,
        startedAt,
        finishedAt,
        durationMs: finishedAt.getTime() - startedAt.getTime(),
        error: "No role profiles to match"
      });
      return { status: "skipped" as const, reason: "no-profiles" };
    }

    // Aggregator searches from each profile (role + keywords + location). Skipped
    // for single-source ("restrictUrls") crawls, which target one specific page.
    const searches = options.restrictUrls?.length
      ? []
      : profiles
          .map((p) => ({
            query: [p.targetRole, ...(p.keywords ?? [])].filter(Boolean).join(" ").slice(0, 120),
            location: p.targetLocation ?? ""
          }))
          .filter((s) => s.query.trim().length > 0);

    // Only skip when there is nothing at all to do — no source URLs AND no
    // aggregator searches. Aggregators (Adzuna/Remotive) work without sources.
    if (urls.length === 0 && searches.length === 0) {
      const finishedAt = new Date();
      await recordRun({
        userId,
        trigger: options.trigger,
        status: "skipped",
        totalSources: 0,
        successfulSources: 0,
        failedSources: 0,
        totalJobs: 0,
        startedAt,
        finishedAt,
        durationMs: finishedAt.getTime() - startedAt.getTime(),
        error: "No sources or searches to crawl"
      });
      return { status: "skipped" as const, reason: "no-sources" };
    }

    const jobs = await crawlJobSourcesWithService(urls, searches, userId);
    const matchedJobs = jobs.filter((job) => jobMatchesProfiles(job, profiles));
    await saveListings(userId, matchedJobs);

    const successfulSources = new Set(matchedJobs.map((j) => j.sourceUrl)).size;
    const failedSources = Math.max(0, urls.length - successfulSources);
    const status = deriveStatus(successfulSources, failedSources);
    const finishedAt = new Date();

    await recordRun({
      userId,
      trigger: options.trigger,
      status,
      totalSources: urls.length,
      successfulSources,
      failedSources,
      totalJobs: matchedJobs.length,
      startedAt,
      finishedAt,
      durationMs: finishedAt.getTime() - startedAt.getTime()
    });

    return {
      status: "crawled" as const,
      count: matchedJobs.length,
      unfilteredCount: jobs.length,
      totalSources: urls.length,
      successfulSources,
      failedSources,
      runStatus: status
    };
  } catch (error) {
    const finishedAt = new Date();
    const message = error instanceof Error ? error.message : "Unknown error";
    await recordRun({
      userId,
      trigger: options.trigger,
      status: "failed",
      totalSources: 0,
      successfulSources: 0,
      failedSources: 0,
      totalJobs: 0,
      startedAt,
      finishedAt,
      durationMs: finishedAt.getTime() - startedAt.getTime(),
      error: message
    });
    throw error;
  }
}

/** Scheduled crawl across every user's sources (called by the internal cron). */
export async function runScheduledCrawl() {
  const grouped = await allSourcesGroupedByUser();
  if (grouped.size === 0) {
    // Seed from any existing profiles, then re-read.
    const profiles = await listAllProfiles();
    const derived = deriveSourcesFromProfiles(profiles);
    for (const item of derived) {
      await upsertSources(item.userId, [
        { url: item.url, sourceType: item.sourceType, label: item.label, actorId: "system" }
      ]);
    }
  }

  const finalGrouped = await allSourcesGroupedByUser();
  if (finalGrouped.size === 0) {
    const now = new Date();
    await recordRun({
      userId: null,
      trigger: "scheduled",
      status: "skipped",
      totalSources: 0,
      successfulSources: 0,
      failedSources: 0,
      totalJobs: 0,
      startedAt: now,
      finishedAt: now,
      durationMs: 0,
      error: "No sources to crawl"
    });
    return { status: "skipped" as const, reason: "no-sources" };
  }

  let totalJobs = 0;
  for (const userId of finalGrouped.keys()) {
    try {
      const result = await runUserCrawl(userId, { trigger: "scheduled", maxSources: 60 });
      if (result.status === "crawled") totalJobs += result.count;
    } catch {
      // runUserCrawl already records the failed run; continue with other users.
    }
  }

  return { status: "scheduled-crawl-complete" as const, users: finalGrouped.size, totalJobs };
}

async function seedSourcesFromProfiles(userId: string, profileId?: string): Promise<void> {
  const profiles = profileId
    ? [await getProfileById(userId, profileId)].filter((p): p is RoleProfile => Boolean(p))
    : await listUserProfiles(userId);
  const derived = deriveSourcesFromProfiles(profiles);
  await upsertSources(
    userId,
    derived.map((item) => ({
      url: item.url,
      sourceType: item.sourceType,
      label: item.label,
      actorId: "system"
    }))
  );
}

async function listUserProfiles(userId: string): Promise<RoleProfile[]> {
  return listProfiles(userId);
}

async function allSourcesGroupedByUser(): Promise<Map<string, string[]>> {
  const result = await query<{ user_id: string; url: string }>(
    "SELECT user_id, url FROM job_sources ORDER BY updated_at DESC LIMIT 2000"
  );
  const grouped = new Map<string, string[]>();
  for (const row of result.rows) {
    const list = grouped.get(row.user_id) ?? [];
    list.push(row.url);
    grouped.set(row.user_id, list);
  }
  return grouped;
}
