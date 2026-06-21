import { parse } from "csv-parse/sync";
import { config } from "../config.js";
import { aiChatJson, withFairAiSlot, type ChatMessage } from "../lib/ai.js";
import { csvRecordToOpportunity } from "../lib/csv.js";
import { serviceUnavailable } from "../lib/httpError.js";
import { localChatModel, resolveLocalBackend, type LocalAiBackend } from "../lib/localAi.js";
import type { AiScope, OpportunityPayload } from "../types.js";
import { appendAiMemory, listAiMemory } from "./aiMemory.js";
import { appendOpportunityPayloads, buildRecentOpportunityContext } from "./opportunities.js";
import { extractOpportunitiesWithLocalAi } from "./crawler.js";
import { isSensitive, routedChat, routedChatStream, type RoutedReply } from "./router.js";
import { resolveCloudConnection } from "./aiConnections.js";
import { cacheKey, getCachedReply, setCachedReply } from "./aiCache.js";
import { saveMemory, type MemoryInput, type MemoryType, type ScoredMemory } from "./memory.js";
import { buildUnifiedMemoryContext } from "./unifiedMemory.js";

function logCacheHit(
  route: string,
  reason: string,
  localBackend?: LocalAiBackend,
  localModel?: string
): void {
  // Content-free: never log prompt text or the reply.
  console.log(
    JSON.stringify({
      event: "ai_cache",
      hit: true,
      route,
      reason,
      ...(route === "local" ? { localBackend, model: localModel } : {})
    })
  );
}

/** Split text into small chunks so a cached reply can be replayed as a stream. */
function chunkText(text: string, size = 24): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += size) {
    chunks.push(text.slice(i, i + size));
  }
  return chunks;
}

const SYSTEM_PROMPT =
  "You are an edge AI assistant for a job-search interview tracker. " +
  "Provide concise and actionable advice. " +
  "When relevant, tie suggestions to the tracked opportunities context. " +
  "Do not reveal or infer data for other users. " +
  "If asked to import or parse, explain what fields are expected.";

const MEMORY_EXTRACTION_SYSTEM_PROMPT =
  "Extract durable, non-sensitive memory from a job-search assistant conversation. " +
  "Return only minified JSON with key memories, an array of objects with keys type, content, confidence. " +
  "Allowed type values: semantic, episodic, working. " +
  "Only store stable user preferences, goals, constraints, recurring facts, or job-search context useful later. " +
  "Do not store passwords, passcodes, API keys, tokens, private keys, SSNs, credit cards, credentials, or secrets. " +
  "If there is nothing worth remembering, return {\"memories\":[]}.";

const memoryTypes = new Set<MemoryType>(["semantic", "episodic", "working"]);
const LARGE_CHAT_TURN_CHARS = 6000;
const LARGE_TURN_MEMORY_CONTEXT_CHARS = 1500;
const LARGE_TURN_OPPORTUNITY_CONTEXT_CHARS = 2500;
const USER_PROFILE_CONTEXT_CHARS = 1200;

function truncateContext(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars).trimEnd()}\n...`;
}

export function selectChatHistoryForBudget(
  systemContent: string,
  history: Array<{ role: "user" | "assistant"; content: string }>,
  userMessage: string,
  budget = config.chatContextCharBudget
): Array<{ role: "user" | "assistant"; content: string }> {
  const baseChars = systemContent.length + userMessage.length;
  let remaining = budget - baseChars;
  if (remaining <= 0) return [];

  const selected: Array<{ role: "user" | "assistant"; content: string }> = [];
  for (let index = history.length - 1; index >= 0; index--) {
    const item = history[index];
    const cost = item.content.length;
    if (cost > remaining) continue;
    selected.push({ role: item.role, content: item.content });
    remaining -= cost;
  }
  return selected.reverse();
}

export function isContextOverflowErrorMessage(message: string): boolean {
  return /context|ctx|token|prompt/i.test(message) && /exceed|maximum|too large|available|overflow/i.test(message);
}

function aiUnavailableError(error: unknown) {
  const detail = error instanceof Error ? error.message : "Unknown error";
  if (isContextOverflowErrorMessage(detail)) {
    return serviceUnavailable(
      "AI prompt exceeds local model context",
      "The pasted text plus conversation context is too large for the current local model. Start a new chat or shorten the job description."
    );
  }
  return serviceUnavailable("AI service unavailable", detail);
}

export function parseDurableMemories(raw: string): MemoryInput[] {
  const parsed = JSON.parse(raw) as unknown;
  const root = parsed && typeof parsed === "object" ? (parsed as { memories?: unknown }) : {};
  const records = Array.isArray(root.memories) ? root.memories : Array.isArray(parsed) ? parsed : [];

  return records
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
    .map((item) => {
      const type = typeof item.type === "string" && memoryTypes.has(item.type as MemoryType)
        ? (item.type as MemoryType)
        : "semantic";
      const content = typeof item.content === "string" ? item.content.trim() : "";
      const confidence = typeof item.confidence === "number" ? item.confidence : 0.7;
      return {
        type,
        content,
        confidence: Math.max(0, Math.min(1, confidence))
      };
    })
    .filter((item) => item.content.length > 0 && item.content.length <= 1000);
}

export async function extractDurableMemory(
  userId: string,
  scope: AiScope,
  userMessage: string,
  reply: string,
  localBackend?: LocalAiBackend
): Promise<number> {
  if (!config.memoryEnabled || isSensitive(userMessage)) {
    return 0;
  }

  try {
    const raw = await withFairAiSlot(userId, () =>
      aiChatJson([
        { role: "system", content: MEMORY_EXTRACTION_SYSTEM_PROMPT },
        {
          role: "user",
          content:
            `Scope: ${scope}\n` +
            `User message:\n${userMessage.slice(0, 4000)}\n\n` +
            `Assistant reply:\n${reply.slice(0, 4000)}`
        }
      ], undefined, localBackend)
    );

    const candidates = parseDurableMemories(raw).filter((item) => !isSensitive(item.content));
    let saved = 0;
    for (const candidate of candidates.slice(0, 5)) {
      await saveMemory(userId, {
        ...candidate,
        source: `ai_chat:${scope}`,
        metadata: {
          scope,
          extractedAt: new Date().toISOString()
        }
      });
      saved += 1;
    }
    return saved;
  } catch (error) {
    console.warn(
      "Semantic memory extraction skipped:",
      error instanceof Error ? error.message : error
    );
    return 0;
  }
}

export type ChatInput = {
  message: string;
  scope: AiScope;
  includeRecentOpportunities?: boolean;
  connectionId?: string;
  localBackend?: LocalAiBackend;
  reasoning?: boolean;
};

/** Build the model messages and gather the relevant local memory for a turn. */
async function prepareChatContext(
  userId: string,
  input: ChatInput
): Promise<{ messages: ChatMessage[]; relevantMemories: ScoredMemory[] }> {
  const memories = await listAiMemory(userId, input.scope, 16);
  const largeTurn = input.message.length >= LARGE_CHAT_TURN_CHARS;
  // One builder call merges durable profile facts + semantic-memory hits.
  const unified = await buildUnifiedMemoryContext(userId, "chat", {
    query: input.message,
    maxChars: USER_PROFILE_CONTEXT_CHARS,
    memoryMaxChars: LARGE_TURN_MEMORY_CONTEXT_CHARS
  });
  const relevantMemories = unified.memories;
  const recentContextRaw = input.includeRecentOpportunities
    ? await buildRecentOpportunityContext(userId)
    : "";
  const recentContext = largeTurn
    ? truncateContext(recentContextRaw, LARGE_TURN_OPPORTUNITY_CONTEXT_CHARS)
    : recentContextRaw;
  const memoryContext = unified.memoryText
    ? `\n\nRelevant local memory:\n${unified.memoryText}`
    : "";
  const profileContext = unified.profileSummary
    ? `\n\nKnown user profile (durable facts; explicit user facts outrank inferences):\n${unified.profileSummary}`
    : "";
  const systemContent =
    `${SYSTEM_PROMPT}${profileContext}${memoryContext}` +
    (recentContext.length > 0
      ? `\n\nCurrent opportunities context:\n${recentContext}`
      : "");
  const history = selectChatHistoryForBudget(
    systemContent,
    memories.map((item) => ({ role: item.role, content: item.content })),
    input.message
  );

  const messages: ChatMessage[] = [
    {
      role: "system",
      content: systemContent
    },
    ...history,
    { role: "user", content: input.message }
  ];

  return { messages, relevantMemories };
}

/** Resolve the cloud connection (explicit pick or user default) for a turn. */
function resolveTurnConnection(userId: string, input: ChatInput) {
  return resolveCloudConnection(userId, input.connectionId);
}

/**
 * Persist the turn (raw memory) and, unless `extract` is false, extract durable
 * memory; returns the saved count. Cache hits skip extraction (the same prompt
 * produced the same memories on the original, uncached turn).
 */
async function persistChatTurn(
  userId: string,
  input: ChatInput,
  reply: string,
  extract = true
): Promise<number> {
  await appendAiMemory(userId, input.scope, "user", input.message);
  await appendAiMemory(userId, input.scope, "assistant", reply);
  return extract
    ? extractDurableMemory(userId, input.scope, input.message, reply, input.localBackend)
    : 0;
}

export async function chat(userId: string, input: ChatInput): Promise<RoutedReply> {
  const { messages, relevantMemories } = await prepareChatContext(userId, input);
  const sensitive = isSensitive(input.message);
  const cloudConnection = await resolveTurnConnection(userId, input);
  const forceCloud = Boolean(input.connectionId);
  const forceLocal = Boolean(input.localBackend);
  const effectiveLocalBackend = resolveLocalBackend(input.localBackend);
  const effectiveLocalModel = localChatModel(effectiveLocalBackend);
  const key = cacheKey(userId, messages, {
    localBackend: effectiveLocalBackend,
    localModel: effectiveLocalModel,
    cloudConnectionId: cloudConnection?.id,
    cloudModel: cloudConnection?.model,
    forceCloud,
    forceLocal
  });

  const cached = sensitive ? null : getCachedReply(key);
  if (cached) {
    logCacheHit(cached.route, cached.reason, cached.localBackend, cached.localModel);
    await persistChatTurn(userId, input, cached.reply, false);
    return {
      reply: cached.reply,
      route: cached.route,
      reason: cached.reason,
      localBackend: cached.localBackend,
      localModel: cached.localModel,
      cached: true,
      memoryUsed: relevantMemories.length > 0,
      memoryCount: relevantMemories.length,
      savedMemoryCount: 0
    };
  }

  let result: RoutedReply;
  try {
    result = await routedChat(
      userId,
      messages,
      input.message,
      cloudConnection,
      forceCloud,
      effectiveLocalBackend,
      forceLocal
    );
  } catch (error) {
    throw aiUnavailableError(error);
  }

  if (!sensitive) {
    setCachedReply(key, {
      reply: result.reply,
      route: result.route,
      reason: result.reason,
      localBackend: result.localBackend,
      localModel: result.localModel
    });
  }
  const savedMemoryCount = await persistChatTurn(userId, input, result.reply);
  return {
    ...result,
    memoryUsed: relevantMemories.length > 0,
    memoryCount: relevantMemories.length,
    savedMemoryCount
  };
}

/**
 * Streaming counterpart to {@link chat}. Streams tokens via `onToken`, then
 * persists memory and resolves with the same metadata shape (the assembled
 * reply is already known once the stream completes).
 */
export async function chatStream(
  userId: string,
  input: ChatInput,
  onToken: (delta: string) => void
): Promise<RoutedReply> {
  const { messages, relevantMemories } = await prepareChatContext(userId, input);
  const sensitive = isSensitive(input.message);
  const cloudConnection = await resolveTurnConnection(userId, input);
  const forceCloud = Boolean(input.connectionId);
  const forceLocal = Boolean(input.localBackend);
  const effectiveLocalBackend = resolveLocalBackend(input.localBackend);
  const effectiveLocalModel = localChatModel(effectiveLocalBackend);
  const key = cacheKey(userId, messages, {
    localBackend: effectiveLocalBackend,
    localModel: effectiveLocalModel,
    cloudConnectionId: cloudConnection?.id,
    cloudModel: cloudConnection?.model,
    forceCloud,
    forceLocal,
    reasoning: Boolean(input.reasoning)
  });

  const cached = sensitive ? null : getCachedReply(key);
  if (cached) {
    logCacheHit(cached.route, cached.reason, cached.localBackend, cached.localModel);
    for (const chunk of chunkText(cached.reply)) onToken(chunk);
    await persistChatTurn(userId, input, cached.reply, false);
    return {
      reply: cached.reply,
      route: cached.route,
      reason: cached.reason,
      localBackend: cached.localBackend,
      localModel: cached.localModel,
      cached: true,
      memoryUsed: relevantMemories.length > 0,
      memoryCount: relevantMemories.length,
      savedMemoryCount: 0
    };
  }

  let result;
  try {
    result = await routedChatStream(
      userId,
      messages,
      input.message,
      onToken,
      cloudConnection,
      forceCloud,
      effectiveLocalBackend,
      forceLocal,
      Boolean(input.reasoning)
    );
  } catch (error) {
    throw aiUnavailableError(error);
  }

  if (!sensitive) {
    setCachedReply(key, {
      reply: result.reply,
      route: result.route,
      reason: result.reason,
      localBackend: result.localBackend,
      localModel: result.localModel
    });
  }
  const savedMemoryCount = await persistChatTurn(userId, input, result.reply);
  return {
    reply: result.reply,
    route: result.route,
    reason: result.reason,
    localBackend: result.localBackend,
    localModel: result.localModel,
    memoryUsed: relevantMemories.length > 0,
    memoryCount: relevantMemories.length,
    savedMemoryCount
  };
}

/** Parse an uploaded file into opportunities and persist them. */
export async function importFile(
  userId: string,
  input: { fileName: string; content: string; scope: AiScope; localBackend?: LocalAiBackend }
): Promise<number> {
  const lowerName = input.fileName.toLowerCase();
  let payloads: OpportunityPayload[] = [];

  if (lowerName.endsWith(".csv") || lowerName.endsWith(".xlsx") || lowerName.endsWith(".xls")) {
    const records = parse(input.content, {
      columns: true,
      skip_empty_lines: true,
      trim: true
    }) as Record<string, string>[];
    payloads = records.map(csvRecordToOpportunity).filter((item) => item.company && item.title);
  } else if (lowerName.endsWith(".json")) {
    const raw = JSON.parse(input.content) as { opportunities?: OpportunityPayload[] };
    payloads = Array.isArray(raw.opportunities)
      ? raw.opportunities.filter((item) => item.company && item.title)
      : [];
  } else {
    payloads = await withFairAiSlot(userId, () =>
      extractOpportunitiesWithLocalAi(input.fileName, input.content, input.localBackend)
    );
  }

  const createdCount = await appendOpportunityPayloads(userId, payloads);
  await appendAiMemory(
    userId,
    input.scope,
    "assistant",
    `Imported ${createdCount} opportunities from file ${input.fileName}.`
  );
  return createdCount;
}
