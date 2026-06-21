import { Router } from "express";
import { config } from "../config.js";
import { asyncHandler } from "../middleware/asyncHandler.js";
import { authMiddleware, getUser, type AuthRequest } from "../middleware/auth.js";
import { serviceUnavailable } from "../lib/httpError.js";
import { listLocalBackends } from "../lib/localAi.js";
import {
  aiChatSchema,
  aiFileIngestSchema,
  aiScopeSchema,
  jdAnalysisSchema,
  memorySaveSchema,
  memorySearchSchema,
  profileRewriteSchema,
  profileFactCategorySchema,
  profileFactCreateSchema,
  profileFactStatusSchema,
  profileFactStatusUpdateSchema
} from "../schemas.js";
import { clearAiMemory, listAiMemory } from "../services/aiMemory.js";
import { chat, chatStream, importFile } from "../services/aiChat.js";
import {
  clearMemory,
  deleteMemory,
  getSemanticMemoryStatus,
  listRecentMemories,
  saveMemory,
  searchMemory
} from "../services/memory.js";
import {
  createProfileFact,
  listProfileFacts,
  updateProfileFactStatus,
  type ProfileFactValue
} from "../services/profileFacts.js";
import { getUserProfileProjection } from "../services/userProfile.js";
import { analyzeJobDescription } from "../services/jdAnalysis.js";
import { rewriteProfileFromInstruction } from "../services/profileRewrite.js";
import { projectResumeBaseFacts, projectRoleProfileFacts } from "../services/factProjection.js";
import { listProfiles } from "../services/roleProfiles.js";
import { listResumeBaseTexts } from "../services/resumeLab.js";
import { recordAppEventSafe } from "../services/appEvents.js";

export const aiRouter = Router();

aiRouter.use(authMiddleware);

function recordAiFailure(userId: string, event: string, error: unknown): void {
  void recordAppEventSafe({
    userId,
    service: "ai",
    level: "error",
    event,
    message: "AI request failed",
    metadata: { error: error instanceof Error ? error.message : "unknown" }
  });
}

aiRouter.get(
  "/backends",
  asyncHandler(async (_req: AuthRequest, res) => {
    res.json({
      defaultLocalBackend: config.localAiBackend,
      localBackends: listLocalBackends()
    });
  })
);

function ensureMemoryEnabled(): void {
  if (!config.memoryEnabled) {
    throw serviceUnavailable("Semantic memory is disabled or no embedding model is configured");
  }
}

aiRouter.get(
  "/memory",
  asyncHandler(async (req: AuthRequest, res) => {
    const scope = aiScopeSchema.parse(req.query.scope ?? "conversation");
    const memories = await listAiMemory(getUser(req).id, scope, 80);
    res.json(memories);
  })
);

aiRouter.post(
  "/memory/clear",
  asyncHandler(async (req: AuthRequest, res) => {
    const scope = aiScopeSchema.parse(req.body?.scope ?? "conversation");
    const deleted = await clearAiMemory(getUser(req).id, scope);
    res.json({ status: "cleared", deleted, scope });
  })
);

aiRouter.post(
  "/chat",
  asyncHandler(async (req: AuthRequest, res) => {
    const input = aiChatSchema.parse(req.body);
    const userId = getUser(req).id;
    let result: Awaited<ReturnType<typeof chat>>;
    try {
      result = await chat(userId, input);
    } catch (error) {
      recordAiFailure(userId, "ai.chat.failed", error);
      throw error;
    }
    res.json({
      scope: input.scope,
      reply: result.reply,
      route: result.route,
      reason: result.reason,
      localBackend: result.localBackend ?? null,
      localModel: result.localModel ?? null,
      cached: Boolean(result.cached),
      memoryUsed: Boolean(result.memoryUsed),
      memoryCount: result.memoryCount ?? 0,
      savedMemoryCount: result.savedMemoryCount ?? 0
    });
  })
);

aiRouter.post(
  "/chat/stream",
  asyncHandler(async (req: AuthRequest, res) => {
    const input = aiChatSchema.parse(req.body);
    const userId = getUser(req).id;
    // Newline-delimited JSON: {"type":"token"} per delta, then {"type":"done"}
    // with metadata, or {"type":"error"}. Headers go out before the first token.
    res.setHeader("Content-Type", "application/x-ndjson");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();
    const write = (obj: Record<string, unknown>) => res.write(`${JSON.stringify(obj)}\n`);

    try {
      const result = await chatStream(userId, input, (delta) =>
        write({ type: "token", value: delta })
      );
      write({
        type: "done",
        scope: input.scope,
        route: result.route,
        reason: result.reason,
        localBackend: result.localBackend ?? null,
        localModel: result.localModel ?? null,
        cached: Boolean(result.cached),
        memoryUsed: Boolean(result.memoryUsed),
        memoryCount: result.memoryCount ?? 0,
        savedMemoryCount: result.savedMemoryCount ?? 0
      });
    } catch (error) {
      recordAiFailure(userId, "ai.chat_stream.failed", error);
      write({ type: "error", error: error instanceof Error ? error.message : "AI request failed" });
    } finally {
      res.end();
    }
  })
);

aiRouter.post(
  "/import-file",
  asyncHandler(async (req: AuthRequest, res) => {
    const input = aiFileIngestSchema.parse(req.body);
    const createdCount = await importFile(getUser(req).id, input);
    res.json({ status: "imported", fileName: input.fileName, createdCount });
  })
);

// --- Canonical user profile facts ---

aiRouter.get(
  "/profile",
  asyncHandler(async (req: AuthRequest, res) => {
    res.json(await getUserProfileProjection(getUser(req).id));
  })
);

aiRouter.get(
  "/profile/facts",
  asyncHandler(async (req: AuthRequest, res) => {
    const status =
      typeof req.query.status === "string" ? profileFactStatusSchema.parse(req.query.status) : undefined;
    const category =
      typeof req.query.category === "string"
        ? profileFactCategorySchema.parse(req.query.category)
        : undefined;
    res.json(await listProfileFacts(getUser(req).id, { status, category }));
  })
);

aiRouter.post(
  "/profile/facts",
  asyncHandler(async (req: AuthRequest, res) => {
    const input = profileFactCreateSchema.parse(req.body);
    const fact = await createProfileFact(getUser(req).id, {
      ...input,
      value: input.value as ProfileFactValue,
      createdBy: "user",
      sources: input.sources ?? [{ sourceType: "manual", sourceLabel: "AI profile" }]
    });
    res.status(201).json(fact);
  })
);

aiRouter.patch(
  "/profile/facts/:id/status",
  asyncHandler(async (req: AuthRequest, res) => {
    const input = profileFactStatusUpdateSchema.parse(req.body);
    res.json(await updateProfileFactStatus(getUser(req).id, req.params.id, input.status, "user", input.note));
  })
);

// Backfill: (re)project the user's role profiles into active facts and their
// resume bases into draft facts. New saves project automatically; this covers
// data that existed before projection and gives the user a manual refresh.
aiRouter.post(
  "/profile/refresh",
  asyncHandler(async (req: AuthRequest, res) => {
    const userId = getUser(req).id;
    let roleProfileFacts = 0;
    for (const profile of await listProfiles(userId)) {
      roleProfileFacts += await projectRoleProfileFacts(userId, profile);
    }
    let resumeFacts = 0;
    for (const base of await listResumeBaseTexts(userId)) {
      resumeFacts += await projectResumeBaseFacts(userId, base);
    }
    res.json({ roleProfileFacts, resumeFacts });
  })
);

// Dedicated long-JD analysis: structured sections instead of free-form chat.
aiRouter.post(
  "/analyze-jd",
  asyncHandler(async (req: AuthRequest, res) => {
    const input = jdAnalysisSchema.parse(req.body);
    res.json(await analyzeJobDescription(getUser(req).id, input));
  })
);

// "Fix my profile" — AI applies a free-text instruction to the user's facts.
aiRouter.post(
  "/profile/rewrite",
  asyncHandler(async (req: AuthRequest, res) => {
    const input = profileRewriteSchema.parse(req.body);
    res.json(await rewriteProfileFromInstruction(getUser(req).id, input.instruction, input.localBackend));
  })
);

// --- Semantic memory (pgvector) ---

aiRouter.get(
  "/memory/status",
  asyncHandler(async (req: AuthRequest, res) => {
    res.json(await getSemanticMemoryStatus(getUser(req).id));
  })
);

aiRouter.get(
  "/memory/recent",
  asyncHandler(async (req: AuthRequest, res) => {
    if (!config.memoryEnabled) {
      res.json([]);
      return;
    }
    res.json(await listRecentMemories(getUser(req).id, 50));
  })
);

aiRouter.post(
  "/memory/items",
  asyncHandler(async (req: AuthRequest, res) => {
    ensureMemoryEnabled();
    const input = memorySaveSchema.parse(req.body);
    const item = await saveMemory(getUser(req).id, input);
    res.status(201).json(item);
  })
);

aiRouter.post(
  "/memory/search",
  asyncHandler(async (req: AuthRequest, res) => {
    ensureMemoryEnabled();
    const { query, topK } = memorySearchSchema.parse(req.body);
    res.json(await searchMemory(getUser(req).id, query, topK));
  })
);

aiRouter.delete(
  "/memory/items/:id",
  asyncHandler(async (req: AuthRequest, res) => {
    if (!config.memoryEnabled) {
      res.json({ deleted: false });
      return;
    }
    const deleted = await deleteMemory(getUser(req).id, req.params.id);
    res.json({ deleted });
  })
);

aiRouter.delete(
  "/memory/items",
  asyncHandler(async (req: AuthRequest, res) => {
    if (!config.memoryEnabled) {
      res.json({ deleted: 0 });
      return;
    }
    const deleted = await clearMemory(getUser(req).id);
    res.json({ deleted });
  })
);
