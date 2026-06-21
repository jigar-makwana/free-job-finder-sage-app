import * as cheerio from "cheerio";
import { query } from "../db/pool.js";
import { generateId } from "../lib/ids.js";
import { safeFetch } from "../lib/safeFetch.js";
import { aiChatJson, type CloudConnection } from "../lib/ai.js";
import type { LocalAiBackend } from "../lib/localAi.js";
import { saveListings } from "./listings.js";
import type { CrawledJob } from "../types.js";

const PAGE_TEXT_LIMIT = 12_000;
const CONCURRENCY = 3;
const MAX_ERRORS_STORED = 100;
const USER_AGENT =
  "Mozilla/5.0 (compatible; FreeJobFinderSageBot/1.0; +https://github.com/)";

const EXTRACT_SYSTEM_PROMPT =
  "You extract job postings from the text of a company career page. " +
  'Return only minified JSON of the form {"listings":[{"title":"","company":"","location":"","url":""}]}. ' +
  "Include only real, individual job postings visible in the text. " +
  "Use an empty string for any field you cannot determine. " +
  'If there are no job postings, return {"listings":[]}.';

export type BatchSummary = {
  id: string;
  fileName: string | null;
  status: string;
  stage: string;
  backend: string;
  totalUrls: number;
  crawled: number;
  extracted: number;
  failed: number;
  listingsSaved: number;
  errors: Array<{ url: string; error: string }>;
  createdAt: string;
  updatedAt: string;
};

export async function createBatch(
  userId: string,
  fileName: string,
  totalUrls: number,
  backendLabel: string
): Promise<string> {
  const id = generateId("batch");
  await query(
    `INSERT INTO crawl_batches (id, user_id, file_name, status, stage, backend, total_urls)
     VALUES ($1, $2, $3, 'running', 'processing', $4, $5)`,
    [id, userId, fileName, backendLabel, totalUrls]
  );
  return id;
}

export async function getBatch(userId: string, id: string): Promise<BatchSummary | null> {
  const result = await query(
    `SELECT id, file_name, status, stage, backend, total_urls, crawled, extracted, failed,
            listings_saved, errors, created_at, updated_at
     FROM crawl_batches WHERE user_id = $1 AND id = $2 LIMIT 1`,
    [userId, id]
  );
  if (result.rowCount === 0) return null;
  const r = result.rows[0];
  return {
    id: r.id,
    fileName: r.file_name,
    status: r.status,
    stage: r.stage,
    backend: r.backend,
    totalUrls: r.total_urls,
    crawled: r.crawled,
    extracted: r.extracted,
    failed: r.failed,
    listingsSaved: r.listings_saved,
    errors: Array.isArray(r.errors) ? r.errors : [],
    createdAt: r.created_at,
    updatedAt: r.updated_at
  };
}

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

function resolveUrl(base: string, href: string): string {
  if (!href) return base;
  try {
    return new URL(href, base).toString();
  } catch {
    return base;
  }
}

/**
 * Fetch a page and reduce it to plain text for the model. Follows redirects
 * manually (career pages commonly 301/302) — each hop re-runs safeFetch so the
 * SSRF guard re-validates the new host.
 */
async function crawlPageText(url: string): Promise<string> {
  let current = url;
  for (let hop = 0; hop < 5; hop += 1) {
    const response = await safeFetch(current, { headers: { "user-agent": USER_AGENT } }, 15_000);
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) throw new Error(`HTTP ${response.status} (no redirect target)`);
      current = new URL(location, current).toString();
      continue;
    }
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const html = await response.text();
    const $ = cheerio.load(html);
    $("script, style, noscript, svg").remove();
    return $("body").text().replace(/\s+/g, " ").trim().slice(0, PAGE_TEXT_LIMIT);
  }
  throw new Error("Too many redirects");
}

type RawListing = { title?: unknown; company?: unknown; location?: unknown; url?: unknown };

async function extractListings(
  sourceUrl: string,
  text: string,
  connection?: CloudConnection,
  localBackend?: LocalAiBackend
): Promise<CrawledJob[]> {
  const reply = await aiChatJson(
    [
      { role: "system", content: EXTRACT_SYSTEM_PROMPT },
      { role: "user", content: `Source URL: ${sourceUrl}\nPage text:\n${text}` }
    ],
    connection,
    localBackend
  );

  const parsed = JSON.parse(reply) as { listings?: RawListing[] };
  const listings = Array.isArray(parsed.listings) ? parsed.listings : [];
  const fallbackCompany = hostnameOf(sourceUrl);

  return listings
    .map((item): CrawledJob | null => {
      const title = typeof item.title === "string" ? item.title.trim() : "";
      if (!title) return null;
      const href = typeof item.url === "string" ? item.url.trim() : "";
      return {
        sourceUrl,
        sourceType: "career_page",
        title: title.slice(0, 300),
        url: href ? resolveUrl(sourceUrl, href) : sourceUrl,
        company: (typeof item.company === "string" && item.company.trim()) || fallbackCompany,
        location: typeof item.location === "string" ? item.location.trim() : "",
        provider: "llm"
      };
    })
    .filter((job): job is CrawledJob => job !== null);
}

/** Run `worker` over `items` with a bounded concurrency pool. */
async function runPool<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  let index = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    for (;;) {
      const current = index;
      index += 1;
      if (current >= items.length) return;
      await worker(items[current]);
    }
  });
  await Promise.all(runners);
}

const RESOLVE_SYSTEM_PROMPT =
  "You are given text listing company / employer names. For each distinct real company you " +
  "recognize, return the URL most likely to LIST current job openings in plain server-rendered HTML. " +
  "STRONGLY PREFER the company's public applicant-tracking-system (ATS) job board if you know its slug: " +
  "Greenhouse (https://boards.greenhouse.io/<slug> or https://job-boards.greenhouse.io/<slug>), " +
  "Lever (https://jobs.lever.co/<slug>), or Ashby (https://jobs.ashbyhq.com/<slug>). " +
  "The slug is usually the company name lowercased with no spaces. " +
  "Only if you do not know an ATS board, fall back to the company's own /careers or /jobs page. " +
  'Return only minified JSON of the form {"companies":[{"name":"","url":"https://..."}]}. ' +
  "Omit any company you do not recognize. Do not return search engines or aggregator job boards.";

function chunkString(text: string, size: number): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += size) chunks.push(text.slice(i, i + size));
  return chunks;
}

/**
 * Turn a file of company names into candidate careers-page URLs via the model.
 * Chunked so large lists stay within bounded generation; the crawl step later
 * validates each guess (wrong/dead URLs simply fail and are logged).
 */
async function resolveCompanyUrls(
  text: string,
  connection?: CloudConnection,
  localBackend?: LocalAiBackend
): Promise<string[]> {
  const urls = new Set<string>();
  for (const chunk of chunkString(text, 4_000).slice(0, 20)) {
    try {
      const reply = await aiChatJson(
        [
          { role: "system", content: RESOLVE_SYSTEM_PROMPT },
          { role: "user", content: chunk }
        ],
        connection,
        localBackend
      );
      const parsed = JSON.parse(reply) as { companies?: Array<{ url?: unknown }> };
      (parsed.companies ?? []).forEach((c) => {
        if (typeof c.url === "string" && /^https?:\/\//i.test(c.url.trim())) {
          urls.add(c.url.trim());
        }
      });
    } catch {
      /* skip a bad chunk; keep resolving the rest */
    }
  }
  return Array.from(urls);
}

/**
 * Background batch. If the file has no literal URLs, first resolves company
 * names to careers-page URLs (stage 'resolving'), then crawls each URL,
 * LLM-extracts structured listings, and saves. Per-URL failures are recorded and
 * skipped; one bad URL never aborts the batch. Fire-and-forget — never throws.
 */
export async function runCareerBatch(
  userId: string,
  batchId: string,
  text: string,
  literalUrls: string[],
  connection?: CloudConnection,
  localBackend?: LocalAiBackend
): Promise<void> {
  const counters = { crawled: 0, extracted: 0, failed: 0, listingsSaved: 0 };
  const errors: Array<{ url: string; error: string }> = [];

  const persist = async () => {
    await query(
      `UPDATE crawl_batches
         SET crawled = $1, extracted = $2, failed = $3, listings_saved = $4,
             errors = $5::jsonb, updated_at = NOW()
       WHERE id = $6`,
      [counters.crawled, counters.extracted, counters.failed, counters.listingsSaved, JSON.stringify(errors), batchId]
    ).catch(() => undefined);
  };

  const recordFailure = (url: string, error: unknown) => {
    counters.failed += 1;
    if (errors.length < MAX_ERRORS_STORED) {
      errors.push({ url, error: error instanceof Error ? error.message : "Unknown error" });
    }
  };

  try {
    // No literal URLs in the file -> treat the contents as company names and let
    // the model resolve careers-page URLs to crawl.
    let urls = literalUrls;
    if (urls.length === 0) {
      await query(
        "UPDATE crawl_batches SET stage = 'resolving', updated_at = NOW() WHERE id = $1",
        [batchId]
      ).catch(() => undefined);
      urls = await resolveCompanyUrls(text, connection, localBackend);
    }

    await query(
      "UPDATE crawl_batches SET total_urls = $1, stage = 'processing', updated_at = NOW() WHERE id = $2",
      [urls.length, batchId]
    ).catch(() => undefined);

    if (urls.length === 0) {
      errors.push({ url: "", error: "No URLs or recognizable company career pages found in the file" });
      await query(
        "UPDATE crawl_batches SET status = 'done', stage = 'done', errors = $1::jsonb, updated_at = NOW() WHERE id = $2",
        [JSON.stringify(errors), batchId]
      ).catch(() => undefined);
      return;
    }

    await runPool(urls, connection ? CONCURRENCY : 2, async (url) => {
      let text: string;
      try {
        text = await crawlPageText(url);
        counters.crawled += 1;
        // Persist crawl progress before the (slower) extraction so the Crawled
        // bar advances ahead of the Extracted bar.
        await persist();
      } catch (error) {
        recordFailure(url, error);
        await persist();
        return;
      }

      try {
        const jobs = await extractListings(url, text, connection, localBackend);
        counters.extracted += 1;
        if (jobs.length > 0) {
          await saveListings(userId, jobs);
          counters.listingsSaved += jobs.length;
        }
      } catch (error) {
        recordFailure(url, error);
      }
      await persist();
    });

    await query(
      `UPDATE crawl_batches SET status = 'done', stage = 'done', updated_at = NOW() WHERE id = $1`,
      [batchId]
    );
  } catch (error) {
    await query(
      `UPDATE crawl_batches SET status = 'failed', stage = 'done', updated_at = NOW() WHERE id = $1`,
      [batchId]
    ).catch(() => undefined);
    console.error("Career batch failed:", error instanceof Error ? error.message : error);
  }
}
