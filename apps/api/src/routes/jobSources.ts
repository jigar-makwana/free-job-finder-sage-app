import { Router } from "express";
import { asyncHandler } from "../middleware/asyncHandler.js";
import { authMiddleware, getUser, type AuthRequest } from "../middleware/auth.js";
import { badRequest, notFound, serviceUnavailable } from "../lib/httpError.js";
import { normalizeSourceUrl, parseUrlsFromText } from "../lib/text.js";
import { extractText } from "../lib/fileText.js";
import { buildCompanySearchUrls } from "../lib/jobBoards.js";
import { localBackendDescription, resolveLocalBackend } from "../lib/localAi.js";
import {
  careerBatchSchema,
  companyBlacklistSchema,
  crawlJobSourcesSchema,
  jobSourceImportSchema,
  jobSourceSchema,
  jobSourceUpdateSchema
} from "../schemas.js";
import { resolveCloudConnection } from "../services/aiConnections.js";
import { createBatch, getBatch, runCareerBatch } from "../services/careerBatch.js";
import type { CloudConnection } from "../lib/ai.js";
import {
  deleteSource,
  getSourceById,
  listSources,
  updateSource,
  upsertSource,
  upsertSources
} from "../services/jobSources.js";
import {
  dismissCompanyListings,
  dismissListing,
  getListing,
  listAiFilteredListings,
  listArchivedListings,
  listListings,
  restoreListing
} from "../services/listings.js";
import {
  addBlacklistedCompany,
  listBlacklistedCompanies,
  removeBlacklistedCompany
} from "../services/blacklistedCompanies.js";
import {
  addBlacklistedJobBoard,
  boardIdentity,
  listBlacklistedJobBoards,
  removeBlacklistedJobBoard
} from "../services/blacklistedJobBoards.js";
import { crawlerHealth, crawlerSessionProgress } from "../services/crawlerRuns.js";
import { extractJobSourcesWithLocalAi, runUserCrawl } from "../services/crawler.js";
import { appendOpportunityPayloads } from "../services/opportunities.js";
import { reviewPendingListingsForUser } from "../services/smartSearch.js";

/** Job source + crawler endpoints (mounted at /api). */
export const jobSourcesRouter = Router();

jobSourcesRouter.use(authMiddleware);

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

/** Reject if `promise` does not settle within `ms` (so the import can fall back). */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_resolve, reject) =>
      setTimeout(() => reject(new Error("timeout")), ms).unref()
    )
  ]);
}

async function runManualCrawlAndReview(
  userId: string,
  options: { trigger: "manual" | "scheduled"; profileId?: string; maxSources?: number; restrictUrls?: string[] }
) {
  const crawlResult = await runUserCrawl(userId, options);
  const reviewResult = await reviewPendingListingsForUser(userId, { profileId: options.profileId });
  return {
    ...crawlResult,
    reviewStatus: reviewResult.status,
    reviewed: reviewResult.reviewed,
    approved: reviewResult.approved,
    rejected: reviewResult.rejected
  };
}

jobSourcesRouter.get(
  "/job-sources",
  asyncHandler(async (req: AuthRequest, res) => {
    res.json(await listSources(getUser(req).id));
  })
);

jobSourcesRouter.post(
  "/job-sources",
  asyncHandler(async (req: AuthRequest, res) => {
    const user = getUser(req);
    const input = jobSourceSchema.parse(req.body);
    const normalized = normalizeSourceUrl(input.url);
    if (!normalized) throw badRequest("Invalid URL");
    await upsertSource(user.id, {
      url: normalized,
      sourceType: input.sourceType,
      label: input.label?.trim() || "",
      actorId: user.id
    });
    res.json({ status: "saved" });
  })
);

jobSourcesRouter.patch(
  "/job-sources/:id",
  asyncHandler(async (req: AuthRequest, res) => {
    const patch = jobSourceUpdateSchema.parse(req.body);
    const ok = await updateSource(getUser(req).id, req.params.id, patch);
    if (!ok) throw notFound("Source not found");
    res.json({ status: "updated" });
  })
);

jobSourcesRouter.delete(
  "/job-sources/:id",
  asyncHandler(async (req: AuthRequest, res) => {
    const ok = await deleteSource(getUser(req).id, req.params.id);
    if (!ok) throw notFound("Source not found");
    res.json({ deleted: true });
  })
);

jobSourcesRouter.post(
  "/job-sources/:id/crawl",
  asyncHandler(async (req: AuthRequest, res) => {
    const user = getUser(req);
    const source = await getSourceById(user.id, req.params.id);
    if (!source) throw notFound("Source not found");
    try {
      const result = await runManualCrawlAndReview(user.id, { trigger: "manual", restrictUrls: [source.url] });
      res.json(result);
    } catch (error) {
      throw serviceUnavailable(
        "Crawler unavailable",
        error instanceof Error ? error.message : "Unknown error"
      );
    }
  })
);

jobSourcesRouter.post(
  "/job-sources/import",
  asyncHandler(async (req: AuthRequest, res) => {
    const user = getUser(req);
    const input = jobSourceImportSchema.parse(req.body);
    const inferredType = input.sourceType ?? "career_page";

    const bytes = Buffer.from(input.fileBase64, "base64");
    if (bytes.length === 0) throw badRequest("Empty or invalid file data");

    let text: string;
    try {
      text = await extractText(input.fileName, bytes);
    } catch (error) {
      console.warn(
        JSON.stringify({
          event: "source_import_extract_failed",
          fileName: input.fileName,
          bytes: bytes.length,
          error: error instanceof Error ? error.message : "unknown"
        })
      );
      throw badRequest("Could not read the uploaded file");
    }

    // Real URLs: literal scan plus AI-extracted; company names become job-board
    // search URLs. The AI step is best-effort and time-bounded so a slow or
    // unavailable model never hangs the import — we fall back to the literal scan.
    const literalUrls = parseUrlsFromText(text);
    let aiUrls: string[] = [];
    let companies: string[] = [];
    try {
      const extracted = await withTimeout(
        extractJobSourcesWithLocalAi(input.fileName, text),
        30_000
      );
      aiUrls = extracted.urls;
      // Cap company names so a huge file does not generate thousands of sources.
      companies = extracted.companies.slice(0, 100);
    } catch {
      /* AI extraction slow or unavailable; proceed with literal URLs only. */
    }

    const realUrls = Array.from(
      new Set([...literalUrls, ...aiUrls].map((u) => normalizeSourceUrl(u)).filter(Boolean))
    );
    const realUrlSet = new Set(realUrls);

    const searchUrls = Array.from(
      new Set(
        companies
          .flatMap((company) => buildCompanySearchUrls(company))
          .map((u) => normalizeSourceUrl(u))
          .filter(Boolean)
      )
    ).filter((url) => !realUrlSet.has(url));

    await upsertSources(
      user.id,
      realUrls.map((url) => ({ url, sourceType: inferredType, actorId: user.id }))
    );
    await upsertSources(
      user.id,
      searchUrls.map((url) => ({ url, sourceType: "job_board" as const, actorId: user.id }))
    );

    res.json({
      status: "imported",
      urlsImported: realUrls.length,
      companiesImported: companies.length,
      searchUrlsAdded: searchUrls.length,
      count: realUrls.length + searchUrls.length
    });
  })
);

jobSourcesRouter.post(
  "/job-sources/batch",
  asyncHandler(async (req: AuthRequest, res) => {
    const user = getUser(req);
    const input = careerBatchSchema.parse(req.body);

    const bytes = Buffer.from(input.fileBase64, "base64");
    if (bytes.length === 0) throw badRequest("Empty or invalid file data");
    let text: string;
    try {
      text = await extractText(input.fileName, bytes);
    } catch {
      throw badRequest("Could not read the uploaded file");
    }

    if (!text.trim()) throw badRequest("The uploaded file appears to be empty");

    // Literal URLs (file of links). If none, the batch resolves company names to
    // careers pages with the model — so a file of company names works too.
    const literalUrls = Array.from(
      new Set(parseUrlsFromText(text).map((u) => normalizeSourceUrl(u)).filter(Boolean))
    );

    let connection: CloudConnection | undefined;
    let localBackend = input.localBackend ? resolveLocalBackend(input.localBackend) : undefined;
    let backendLabel = localBackendDescription(localBackend);
    if (input.connectionId) {
      const resolved = await resolveCloudConnection(user.id, input.connectionId);
      if (!resolved) throw notFound("Connection not found");
      connection = resolved;
      backendLabel = `cloud (${resolved.model})`;
    }

    const batchId = await createBatch(user.id, input.fileName, literalUrls.length, backendLabel);
    // Fire-and-forget: the batch resolves (if needed), crawls, extracts in the background.
    void runCareerBatch(user.id, batchId, text, literalUrls, connection, localBackend);

    res.status(202).json({ batchId, totalUrls: literalUrls.length });
  })
);

jobSourcesRouter.get(
  "/job-sources/batch/:id",
  asyncHandler(async (req: AuthRequest, res) => {
    const batch = await getBatch(getUser(req).id, req.params.id);
    if (!batch) throw notFound("Batch not found");
    res.json(batch);
  })
);

jobSourcesRouter.get(
  "/job-board-jobs",
  asyncHandler(async (req: AuthRequest, res) => {
    res.json(await listListings(getUser(req).id));
  })
);

jobSourcesRouter.get(
  "/blacklisted-companies",
  asyncHandler(async (req: AuthRequest, res) => {
    res.json(await listBlacklistedCompanies(getUser(req).id));
  })
);

jobSourcesRouter.post(
  "/blacklisted-companies",
  asyncHandler(async (req: AuthRequest, res) => {
    const input = companyBlacklistSchema.parse(req.body);
    try {
      const company = await addBlacklistedCompany(
        getUser(req).id,
        input.companyName,
        input.reason || "manual blacklist"
      );
      await dismissCompanyListings(getUser(req).id, company.companyName);
      res.json({ status: "blacklisted", company });
    } catch (error) {
      if (error instanceof Error && error.message === "INVALID_COMPANY") {
        throw badRequest("Invalid company name");
      }
      throw error;
    }
  })
);

jobSourcesRouter.delete(
  "/blacklisted-companies/:id",
  asyncHandler(async (req: AuthRequest, res) => {
    const ok = await removeBlacklistedCompany(getUser(req).id, req.params.id);
    if (!ok) throw notFound("Blacklisted company not found");
    res.json({ deleted: true });
  })
);

jobSourcesRouter.get(
  "/blacklisted-job-boards",
  asyncHandler(async (req: AuthRequest, res) => {
    res.json(await listBlacklistedJobBoards(getUser(req).id));
  })
);

jobSourcesRouter.delete(
  "/blacklisted-job-boards/:id",
  asyncHandler(async (req: AuthRequest, res) => {
    const ok = await removeBlacklistedJobBoard(getUser(req).id, req.params.id);
    if (!ok) throw notFound("Blacklisted job board not found");
    res.json({ deleted: true });
  })
);

jobSourcesRouter.get(
  "/job-board-jobs/filtered",
  asyncHandler(async (req: AuthRequest, res) => {
    res.json(await listAiFilteredListings(getUser(req).id));
  })
);

// Registered before the /:id routes so "archived" isn't captured as an id.
jobSourcesRouter.get(
  "/job-board-jobs/archived",
  asyncHandler(async (req: AuthRequest, res) => {
    res.json(await listArchivedListings(getUser(req).id));
  })
);

jobSourcesRouter.post(
  "/job-board-jobs/:id/restore",
  asyncHandler(async (req: AuthRequest, res) => {
    const ok = await restoreListing(getUser(req).id, req.params.id);
    if (!ok) throw notFound("Job not found");
    res.json({ restored: true });
  })
);

jobSourcesRouter.post(
  "/job-board-jobs/:id/promote",
  asyncHandler(async (req: AuthRequest, res) => {
    const user = getUser(req);
    const listing = await getListing(user.id, req.params.id);
    if (!listing) throw notFound("Job not found");

    const company = listing.company || hostnameOf(listing.url) || "Unknown";
    const created = await appendOpportunityPayloads(user.id, [
      {
        company,
        title: listing.title || "Untitled role",
        status: "Saved",
        priority: "Medium",
        jobUrl: listing.url,
        location: listing.location || undefined
      }
    ]);
    // Remove it from the crawled list once it's in the pipeline.
    await dismissListing(user.id, listing.id);
    res.json({ status: "promoted", created });
  })
);

jobSourcesRouter.post(
  "/job-board-jobs/:id/blacklist-company",
  asyncHandler(async (req: AuthRequest, res) => {
    const user = getUser(req);
    const listing = await getListing(user.id, req.params.id);
    if (!listing) throw notFound("Job not found");
    const companyName = listing.company || hostnameOf(listing.url) || hostnameOf(listing.sourceUrl);
    if (!companyName) throw badRequest("Could not determine company for this job");
    const company = await addBlacklistedCompany(user.id, companyName, "blacklisted from matched jobs");
    const dismissed = await dismissCompanyListings(user.id, company.companyName);
    res.json({ status: "blacklisted", company, dismissed });
  })
);

jobSourcesRouter.post(
  "/job-board-jobs/:id/blacklist-board",
  asyncHandler(async (req: AuthRequest, res) => {
    const user = getUser(req);
    const listing = await getListing(user.id, req.params.id);
    if (!listing) throw notFound("Job not found");
    const { key, label } = boardIdentity(listing.provider, listing.sourceUrl, listing.url);
    if (!key) throw badRequest("Could not determine the job board for this listing");
    const board = await addBlacklistedJobBoard(user.id, key, label, "blacklisted from matched jobs");
    // No row mutation needed: listListings hides blacklisted-board listings live.
    res.json({ status: "blacklisted", board });
  })
);

jobSourcesRouter.delete(
  "/job-board-jobs/:id",
  asyncHandler(async (req: AuthRequest, res) => {
    const ok = await dismissListing(getUser(req).id, req.params.id);
    if (!ok) throw notFound("Job not found");
    res.json({ dismissed: true });
  })
);

jobSourcesRouter.post(
  "/job-sources/crawl",
  asyncHandler(async (req: AuthRequest, res) => {
    const input = crawlJobSourcesSchema.parse(req.body ?? {});
    try {
      const result = await runManualCrawlAndReview(getUser(req).id, {
        trigger: input.trigger ?? "manual",
        profileId: input.profileId,
        maxSources: input.maxSources
      });
      res.json(result);
    } catch (error) {
      if (error instanceof Error && error.message === "PROFILE_NOT_FOUND") {
        throw notFound("Profile not found");
      }
      throw serviceUnavailable(
        "Crawler unavailable",
        error instanceof Error ? error.message : "Unknown error"
      );
    }
  })
);

jobSourcesRouter.get(
  "/crawler/health",
  asyncHandler(async (req: AuthRequest, res) => {
    res.json(await crawlerHealth(getUser(req).id));
  })
);

function parseProgressSince(raw: unknown): Date {
  const value = Array.isArray(raw) ? raw[0] : raw;
  const parsed = typeof value === "string" && value.trim() ? new Date(value) : new Date();
  if (Number.isNaN(parsed.getTime())) return new Date();
  const now = Date.now();
  return parsed.getTime() > now ? new Date(now) : parsed;
}

jobSourcesRouter.get(
  "/crawler/progress",
  asyncHandler(async (req: AuthRequest, res) => {
    res.json(await crawlerSessionProgress(getUser(req).id, parseProgressSince(req.query.since)));
  })
);
