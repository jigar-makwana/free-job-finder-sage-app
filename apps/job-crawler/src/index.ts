import express from "express";
import { z } from "zod";
import * as cheerio from "cheerio";
import { chromium, type Browser } from "playwright";
import { lookup } from "node:dns/promises";
import net from "node:net";

const app = express();
app.disable("x-powered-by");
const port = Number(process.env.PORT ?? 4200);
const externalCrawlerUrl = process.env.EXTERNAL_CRAWLER_URL ?? "";
// Adzuna job-search aggregator (free key). Disabled unless both are set.
const adzunaAppId = process.env.ADZUNA_APP_ID ?? "";
const adzunaAppKey = process.env.ADZUNA_APP_KEY ?? "";
// Headless-browser rendering for JS/SPA career pages (Part B). On by default.
const renderJs = !["0", "false", "no", "off"].includes((process.env.RENDER_JS ?? "true").toLowerCase());

// One shared Chromium instance, launched lazily and reused across requests.
let browserPromise: Promise<Browser> | null = null;
function getBrowser(): Promise<Browser> {
  if (!browserPromise) {
    browserPromise = chromium
      .launch({
        headless: true,
        // --no-sandbox is required to run Chromium inside the (unprivileged)
        // container; --disable-dev-shm-usage avoids crashes on small /dev/shm.
        args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"]
      })
      .catch((error) => {
        browserPromise = null; // allow a later retry if the first launch failed
        throw error;
      });
  }
  return browserPromise;
}

/** Render a JS-heavy page with headless Chromium and return its final HTML. */
async function renderPageHtml(url: string, timeoutMs = 20000): Promise<string> {
  const browser = await getBrowser();
  const context = await browser.newContext({
    userAgent: "Mozilla/5.0 (compatible; FreeJobFinderSageBot/1.0; +headless)"
  });
  const page = await context.newPage();
  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: timeoutMs });
    // Let SPA frameworks inject the job listings after initial load.
    await page.waitForTimeout(2500);
    return await page.content();
  } finally {
    await context.close();
  }
}
// When enabled, refuse to fetch URLs that resolve to private/loopback ranges.
const blockPrivateNetworkFetches = ["1", "true", "yes", "on"].includes(
  (process.env.BLOCK_PRIVATE_NETWORK_FETCHES ?? "").toLowerCase()
);

function isPrivateAddress(address: string): boolean {
  if (net.isIPv4(address)) {
    const [a, b] = address.split(".").map(Number);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  const lower = address.toLowerCase();
  if (lower === "::1" || lower === "::" || lower.startsWith("fe80")) return true;
  if (lower.startsWith("fc") || lower.startsWith("fd")) return true;
  if (lower.startsWith("::ffff:")) return isPrivateAddress(lower.slice(7));
  return false;
}

async function assertPublicHost(hostname: string): Promise<void> {
  const addresses = net.isIP(hostname)
    ? [hostname]
    : (await lookup(hostname, { all: true })).map((entry) => entry.address);
  for (const address of addresses) {
    if (isPrivateAddress(address)) {
      throw new Error(`Blocked request to private address (${address}) for host ${hostname}`);
    }
  }
}

const crawlSchema = z.object({
  urls: z.array(z.string().url()).default([]),
  // Optional aggregator searches derived from role profiles.
  searches: z
    .array(z.object({ query: z.string().min(1), location: z.string().optional() }))
    .optional()
});

type JobListing = {
  sourceUrl: string;
  sourceType: "career_page" | "job_board";
  title: string;
  url: string;
  company?: string;
  location?: string;
  provider: string;
};

type CrawlError = {
  url?: string;
  search?: string;
  provider?: string;
  error: string;
};

app.use(express.json({ limit: "10mb" }));

app.get("/health", (_req, res) => {
  res.json({ status: "ok" });
});

async function fetchWithTimeout(url: string, init: RequestInit = {}, timeoutMs = 12000) {
  if (blockPrivateNetworkFetches) {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`Blocked non-http(s) URL: ${parsed.protocol}`);
    }
    await assertPublicHost(parsed.hostname);
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}

function safeErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error || "unknown error");
}

function toAbsoluteUrl(baseUrl: string, href: string) {
  if (!href) return "";
  try {
    return new URL(href, baseUrl).toString();
  } catch {
    return "";
  }
}

function inferProvider(url: string) {
  const lower = url.toLowerCase();
  if (lower.includes("lever.co")) return "lever";
  if (lower.includes("greenhouse")) return "greenhouse";
  if (lower.includes("ashbyhq.com")) return "ashby";
  if (lower.includes("smartrecruiters")) return "smartrecruiters";
  if (lower.includes("workable.com")) return "workable";
  if (lower.includes("recruitee.com")) return "recruitee";
  if (lower.includes("workday")) return "workday";
  return "generic";
}

function providerForUrl(url: string): string {
  const host = new URL(url).hostname.toLowerCase();
  if (host.endsWith("indeed.com")) return "indeed";
  if (host.endsWith("glassdoor.com")) return "glassdoor";
  if (host.endsWith("linkedin.com")) return "linkedin";
  return inferProvider(url);
}

function detectProviderSecurityBlock(sourceUrl: string, status: number, html: string): string | null {
  const provider = providerForUrl(sourceUrl);
  const title = html.match(/<title[^>]*>([^<]+)/i)?.[1]?.trim() ?? "";
  const lower = `${title}\n${html.slice(0, 5000)}`.toLowerCase();
  if (provider === "indeed" && (status === 401 || status === 403 || lower.includes("security check - indeed"))) {
    return "Indeed blocked crawler access with a Security Check page";
  }
  if (provider === "glassdoor" && (status === 401 || status === 403 || lower.includes("security | glassdoor"))) {
    return "Glassdoor blocked crawler access with a Security page";
  }
  return null;
}

function stripHtml(value: string): string {
  return value.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

function searchTokens(query: string): string[] {
  return Array.from(
    new Set(
      query
        .toLowerCase()
        .split(/[^a-z0-9+#.]+/)
        .map((token) => token.trim())
        .filter((token) => token.length >= 3)
    )
  );
}

function matchesSearchText(query: string, text: string): boolean {
  const haystack = text.toLowerCase();
  const tokens = searchTokens(query);
  if (tokens.length === 0) return true;
  return tokens.some((token) => haystack.includes(token));
}

function extractGenericJobs(sourceUrl: string, html: string): JobListing[] {
  const $ = cheerio.load(html);
  const seen = new Set<string>();
  const jobs: JobListing[] = [];
  $("a[href]").each((_idx, el) => {
    const text = $(el).text().trim().replace(/\s+/g, " ");
    const href = $(el).attr("href") || "";
    if (!text || text.length < 3) return;
    if (!/(engineer|developer|manager|analyst|scientist|designer|architect|specialist|lead|intern|product|qa|ops|sales|support)/i.test(text)) {
      return;
    }
    const absoluteUrl = toAbsoluteUrl(sourceUrl, href);
    if (!absoluteUrl || seen.has(absoluteUrl)) return;
    seen.add(absoluteUrl);
    jobs.push({
      sourceUrl,
      sourceType: "career_page",
      title: text,
      url: absoluteUrl,
      provider: inferProvider(sourceUrl)
    });
  });
  return jobs.slice(0, 80);
}

async function tryProviderApi(sourceUrl: string): Promise<JobListing[]> {
  const parsed = new URL(sourceUrl);
  const provider = inferProvider(sourceUrl);
  const slug = parsed.pathname.split("/").filter(Boolean)[0] || parsed.hostname.split(".")[0];

  try {
    if (provider === "lever" && slug) {
      const apiUrl = `https://api.lever.co/v0/postings/${slug}?mode=json`;
      const response = await fetchWithTimeout(apiUrl);
      if (!response.ok) return [];
      const raw = (await response.json()) as Array<{ text?: string; hostedUrl?: string; categories?: { location?: string } }>;
      return raw.slice(0, 80).map((item) => ({
        sourceUrl,
        sourceType: "career_page",
        title: item.text || "Untitled role",
        url: item.hostedUrl || sourceUrl,
        location: item.categories?.location,
        provider: "lever"
      }));
    }

    if (provider === "greenhouse" && slug) {
      const apiUrl = `https://boards-api.greenhouse.io/v1/boards/${slug}/jobs?content=true`;
      const response = await fetchWithTimeout(apiUrl);
      if (!response.ok) return [];
      const raw = (await response.json()) as { jobs?: Array<{ title?: string; absolute_url?: string; location?: { name?: string } }> };
      return (raw.jobs || []).slice(0, 80).map((item) => ({
        sourceUrl,
        sourceType: "career_page",
        title: item.title || "Untitled role",
        url: item.absolute_url || sourceUrl,
        location: item.location?.name,
        provider: "greenhouse"
      }));
    }

    if (provider === "ashby" && slug) {
      const apiUrl = `https://api.ashbyhq.com/posting-api/job-board/${slug}?includeCompensation=false`;
      const response = await fetchWithTimeout(apiUrl);
      if (!response.ok) return [];
      const raw = (await response.json()) as { jobs?: Array<{ title?: string; jobUrl?: string; location?: string }> };
      return (raw.jobs || []).slice(0, 80).map((item) => ({
        sourceUrl,
        sourceType: "career_page",
        title: item.title || "Untitled role",
        url: item.jobUrl || sourceUrl,
        location: item.location,
        provider: "ashby"
      }));
    }

    if (provider === "smartrecruiters" && slug) {
      const apiUrl = `https://api.smartrecruiters.com/v1/companies/${slug}/postings?limit=80`;
      const response = await fetchWithTimeout(apiUrl);
      if (!response.ok) return [];
      const raw = (await response.json()) as {
        content?: Array<{ name?: string; ref?: string; location?: { city?: string; region?: string; country?: string } }>;
      };
      return (raw.content || []).slice(0, 80).map((item) => ({
        sourceUrl,
        sourceType: "career_page",
        title: item.name || "Untitled role",
        url: item.ref || sourceUrl,
        location: [item.location?.city, item.location?.region, item.location?.country].filter(Boolean).join(", "),
        provider: "smartrecruiters"
      }));
    }

    if (provider === "workable" && slug) {
      const apiUrl = `https://apply.workable.com/api/v1/widget/accounts/${slug}?details=false`;
      const response = await fetchWithTimeout(apiUrl);
      if (!response.ok) return [];
      const raw = (await response.json()) as {
        jobs?: Array<{ title?: string; url?: string; shortlink?: string; city?: string; country?: string }>;
      };
      return (raw.jobs || []).slice(0, 80).map((item) => ({
        sourceUrl,
        sourceType: "career_page",
        title: item.title || "Untitled role",
        url: item.url || item.shortlink || sourceUrl,
        location: [item.city, item.country].filter(Boolean).join(", "),
        provider: "workable"
      }));
    }

    if (provider === "recruitee" && slug) {
      const apiUrl = `https://${slug}.recruitee.com/api/offers/`;
      const response = await fetchWithTimeout(apiUrl);
      if (!response.ok) return [];
      const raw = (await response.json()) as {
        offers?: Array<{ title?: string; careers_url?: string; location?: string }>;
      };
      return (raw.offers || []).slice(0, 80).map((item) => ({
        sourceUrl,
        sourceType: "career_page",
        title: item.title || "Untitled role",
        url: item.careers_url || sourceUrl,
        location: item.location,
        provider: "recruitee"
      }));
    }
  } catch {
    return [];
  }

  return [];
}

async function crawlSource(sourceUrl: string): Promise<JobListing[]> {
  if (externalCrawlerUrl) {
    try {
      const response = await fetchWithTimeout(
        `${externalCrawlerUrl.replace(/\/$/, "")}/crawl`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ urls: [sourceUrl] })
        },
        20000
      );
      if (response.ok) {
        const payload = (await response.json()) as { jobs?: JobListing[] };
        if (Array.isArray(payload.jobs)) {
          return payload.jobs;
        }
      }
    } catch {
      // fall back to built-in crawler
    }
  }

  const providerJobs = await tryProviderApi(sourceUrl);
  if (providerJobs.length > 0) {
    return providerJobs;
  }

  // Static fetch first (fast, cheap).
  let staticJobs: JobListing[] = [];
  try {
    const response = await fetchWithTimeout(sourceUrl, {}, 15000);
    const html = await response.text();
    const blockReason = detectProviderSecurityBlock(sourceUrl, response.status, html);
    if (blockReason) {
      throw new Error(`${blockReason} (HTTP ${response.status})`);
    }
    if (response.ok) {
      staticJobs = extractGenericJobs(sourceUrl, html);
    }
  } catch (error) {
    const provider = providerForUrl(sourceUrl);
    if (provider === "indeed" || provider === "glassdoor") {
      throw error;
    }
    /* fall through to render */
  }

  // SPA fallback: when static yields little, the listings are probably injected
  // by JS — render with headless Chromium and re-extract.
  if (renderJs && staticJobs.length < 3) {
    try {
      const rendered = extractGenericJobs(sourceUrl, await renderPageHtml(sourceUrl));
      if (rendered.length > staticJobs.length) return rendered;
    } catch {
      /* render failed (timeout/launch); keep the static result */
    }
  }

  if (staticJobs.length === 0) {
    throw new Error(`No jobs from ${sourceUrl}`);
  }
  return staticJobs;
}

/**
 * Query legitimate job-search APIs for a role + location instead of scraping
 * gated sites. Adzuna (US, needs a free key) covers the broad market; Remotive
 * (no key) covers remote roles. Returns structured listings.
 */
async function searchAggregators(queryRaw: string, locationRaw: string): Promise<JobListing[]> {
  const query = queryRaw.trim().slice(0, 120);
  if (!query) return [];
  const location = locationRaw.trim().slice(0, 80);
  const jobs: JobListing[] = [];

  if (adzunaAppId && adzunaAppKey) {
    try {
      const params = new URLSearchParams({
        app_id: adzunaAppId,
        app_key: adzunaAppKey,
        results_per_page: "50",
        what: query,
        "content-type": "application/json"
      });
      if (location && !/remote/i.test(location)) params.set("where", location);
      const url = `https://api.adzuna.com/v1/api/jobs/us/search/1?${params.toString()}`;
      const response = await fetchWithTimeout(url, {}, 12000);
      if (response.ok) {
        const raw = (await response.json()) as {
          results?: Array<{ title?: string; redirect_url?: string; location?: { display_name?: string }; company?: { display_name?: string } }>;
        };
        for (const item of (raw.results || []).slice(0, 50)) {
          jobs.push({
            sourceUrl: "adzuna:search",
            sourceType: "job_board",
            title: item.title || "Untitled role",
            url: item.redirect_url || "https://www.adzuna.com",
            company: item.company?.display_name,
            location: item.location?.display_name,
            provider: "adzuna"
          });
        }
      }
    } catch {
      /* aggregator unavailable; continue */
    }
  }

  try {
    const url = `https://remotive.com/api/remote-jobs?search=${encodeURIComponent(query)}&limit=50`;
    const response = await fetchWithTimeout(url, {}, 12000);
    if (response.ok) {
      const raw = (await response.json()) as {
        jobs?: Array<{ title?: string; url?: string; company_name?: string; candidate_required_location?: string }>;
      };
      for (const item of (raw.jobs || []).slice(0, 50)) {
        jobs.push({
          sourceUrl: "remotive:search",
          sourceType: "job_board",
          title: item.title || "Untitled role",
          url: item.url || "https://remotive.com",
          company: item.company_name,
          location: item.candidate_required_location || "Remote",
          provider: "remotive"
        });
      }
    }
  } catch {
    /* aggregator unavailable; continue */
  }

  // Arbeitnow removed 2026-06-07: it is a Germany/EU job board feeding a US-only
  // search — 0 of 144 listings were ever approved (all non-US). Net waste: every
  // result still cost an AI review before being rejected.

  // Jobicy: keyless remote-jobs API. Fetch USA-eligible remote roles, then keep
  // only those matching the user's query (same approach as Arbeitnow).
  try {
    const response = await fetchWithTimeout(
      "https://jobicy.com/api/v2/remote-jobs?count=50&geo=usa",
      {},
      12000
    );
    if (response.ok) {
      const raw = (await response.json()) as {
        jobs?: Array<{
          url?: string;
          jobTitle?: string;
          companyName?: string;
          jobGeo?: string;
          jobIndustry?: string | string[];
          jobExcerpt?: string;
        }>;
      };
      for (const item of raw.jobs || []) {
        const industry = Array.isArray(item.jobIndustry) ? item.jobIndustry.join(" ") : item.jobIndustry;
        const searchText = [
          item.jobTitle,
          item.companyName,
          item.jobGeo,
          industry,
          stripHtml(item.jobExcerpt || "")
        ]
          .filter(Boolean)
          .join(" ");
        if (!matchesSearchText(query, searchText)) continue;
        jobs.push({
          sourceUrl: "jobicy:search",
          sourceType: "job_board",
          title: item.jobTitle || "Untitled role",
          url: item.url || "https://jobicy.com",
          company: item.companyName,
          location: item.jobGeo || "Remote",
          provider: "jobicy"
        });
        if (jobs.filter((job) => job.provider === "jobicy").length >= 50) break;
      }
    }
  } catch {
    /* aggregator unavailable; continue */
  }

  return jobs;
}

app.post("/crawl", async (req, res) => {
  const parsed = crawlSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  const allJobs: JobListing[] = [];
  const errors: CrawlError[] = [];
  for (const url of parsed.data.urls.slice(0, 40)) {
    try {
      const jobs = await crawlSource(url);
      allJobs.push(...jobs);
    } catch (error) {
      errors.push({ url, provider: providerForUrl(url), error: safeErrorMessage(error) });
      continue;
    }
  }

  // Aggregator searches derived from the user's profiles (role + location).
  for (const search of (parsed.data.searches ?? []).slice(0, 10)) {
    try {
      allJobs.push(...(await searchAggregators(search.query, search.location ?? "")));
    } catch (error) {
      errors.push({
        search: `${search.query}${search.location ? ` @ ${search.location}` : ""}`,
        provider: "aggregators",
        error: safeErrorMessage(error)
      });
      continue;
    }
  }

  return res.json({
    jobs: allJobs,
    errors,
    providerStatus: {
      adzuna: adzunaAppId && adzunaAppKey ? "configured" : "disabled",
      remotive: "configured",
      jobicy: "configured",
      indeed: "blocked-by-provider-security",
      glassdoor: "blocked-by-provider-security"
    }
  });
});

app.listen(port, () => {
  console.log(`Crawler service listening on :${port}`);
});
