/**
 * Centralized, validated runtime configuration.
 *
 * Reading every environment variable in one place keeps the rest of the code
 * free of `process.env` lookups and makes misconfiguration obvious at startup.
 */

function required(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback;
  if (value === undefined || value === "") {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function bool(name: string, fallback: boolean): boolean {
  const value = process.env[name];
  if (value === undefined) return fallback;
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

function placeholder(value: string): boolean {
  return value.includes("CHANGE_ME") || value.includes("REPLACE_WITH");
}

type LocalAiBackend = "ollama" | "llama_cpp";

function localBackend(name: string, fallback: LocalAiBackend): LocalAiBackend {
  const value = (process.env[name] ?? fallback).trim();
  if (value === "ollama" || value === "llama_cpp") {
    return value;
  }
  throw new Error(`Invalid ${name}: expected "ollama" or "llama_cpp"`);
}

const isProduction = (process.env.NODE_ENV ?? "development") === "production";
const configuredOllamaModel = (process.env.OLLAMA_MODEL ?? "gemma4:e4b").trim();
const configuredLlamaCppBaseUrl = (process.env.LLAMA_CPP_BASE_URL ?? "").trim().replace(/\/$/, "");
const configuredLlamaCppModel = (process.env.LLAMA_CPP_MODEL ?? "").trim();
const configuredOllamaEmbedModel = (process.env.OLLAMA_EMBED_MODEL ?? "").trim();
const configuredLlamaCppEmbedModel = (process.env.LLAMA_CPP_EMBED_MODEL ?? "").trim();
const configuredLocalAiBackend = localBackend("LOCAL_AI_BACKEND", "ollama");
const configuredEmbedBackend = localBackend(
  "EMBED_BACKEND",
  configuredLlamaCppEmbedModel && !configuredOllamaEmbedModel ? "llama_cpp" : "ollama"
);
const ollamaEnabled = Boolean(configuredOllamaModel);
const llamaCppEnabled = Boolean(configuredLlamaCppBaseUrl && configuredLlamaCppModel);

if (!ollamaEnabled && !llamaCppEnabled) {
  throw new Error("At least one local AI backend must be configured (Ollama or llama.cpp)");
}
if (configuredLocalAiBackend === "ollama" && !ollamaEnabled) {
  throw new Error("LOCAL_AI_BACKEND=ollama but OLLAMA_MODEL is not configured");
}
if (configuredLocalAiBackend === "llama_cpp" && !llamaCppEnabled) {
  throw new Error(
    "LOCAL_AI_BACKEND=llama_cpp but LLAMA_CPP_BASE_URL or LLAMA_CPP_MODEL is not configured"
  );
}

const configuredEmbedModel =
  configuredEmbedBackend === "llama_cpp" ? configuredLlamaCppEmbedModel : configuredOllamaEmbedModel;
// The API embeds via the AI gateway, not the backend directly, so "available"
// just means an embed model is configured — NOT that the backend has a CHAT
// model. This lets an embed-only Ollama (OLLAMA_MODEL empty) power semantic
// memory alongside llama.cpp chat. The gateway enforces real reachability.
const embedBackendAvailable = Boolean(configuredEmbedModel);
const requestedMemoryEnabled = bool("MEMORY_ENABLED", Boolean(configuredEmbedModel));

// In production we refuse to boot with the well-known local development
// secrets so the app can never be exposed with default credentials.
function secret(name: string, devFallback: string): string {
  const value = process.env[name];
  if (isProduction && (!value || value === devFallback || placeholder(value))) {
    throw new Error(
      `Refusing to start: ${name} is unset or uses an insecure placeholder/default in production.`
    );
  }
  return value ?? devFallback;
}

export const config = {
  isProduction,
  port: Number(process.env.PORT ?? 4000),

  postgresUrl: required(
    "POSTGRES_URL",
    "postgresql://tracker:trackerpass@sage-postgres:5432/jobsearch"
  ),

  jwtSecret: secret("JWT_SECRET", "replace-this-in-production"),
  jwtExpiresIn: process.env.JWT_EXPIRES_IN ?? "7d",
  credentialsEncryptionKey: secret(
    "CREDENTIALS_ENCRYPTION_KEY",
    process.env.JWT_SECRET ?? "local-dev-credential-key"
  ),

  aiGatewayUrl: process.env.AI_GATEWAY_URL ?? "http://sage-ai-gateway:4100",
  appServiceUrl: (process.env.APP_SERVICE_URL ?? "http://sage-app").replace(/\/$/, ""),
  aiGatewayToken: secret("AI_GATEWAY_TOKEN", "local-ai-gateway-token"),
  localAiBackend: configuredLocalAiBackend,
  ollamaEnabled,
  ollamaModel: configuredOllamaModel,
  ollamaNumCtx: Number(process.env.OLLAMA_NUM_CTX ?? 8192),
  llamaCppEnabled,
  llamaCppBaseUrl: configuredLlamaCppBaseUrl,
  llamaCppModel: configuredLlamaCppModel,
  aiTotalCapacity: Number(process.env.AI_TOTAL_CAPACITY ?? 4),
  smartSearchCycleCap: Math.max(1, Number(process.env.SMART_SEARCH_CYCLE_CAP ?? 30)),
  // Max pending listings any single provider may hold per user. Once a provider is
  // at this cap, the crawl stops adding more of it so no source floods the queue and
  // AI review (source-balanced) keeps up. 0 disables the cap.
  pendingCapPerProvider: Math.max(0, Number(process.env.SMART_SEARCH_PENDING_CAP_PER_PROVIDER ?? 400)),
  // Max already-approved listings the post-match cleanup pass re-reviews per user per tick
  // (un-approves off-target matches that slipped through). Drains the legacy backlog over a
  // few ticks, then idles. 0 disables the cleanup pass.
  cleanupReviewCap: Math.max(0, Number(process.env.SMART_SEARCH_CLEANUP_CAP ?? 150)),
  // Retention: rejected listings not re-seen by the crawl for this many days are treated as
  // expired and purged (they're a "don't re-review" cache, so only stale ones are safe to drop).
  // 0 disables the retention purge.
  rejectedRetentionDays: Math.max(0, Number(process.env.RETENTION_REJECTED_DAYS ?? 7)),
  // Matched (approved) listings older than this many days (by crawled_at / "Found" date) are
  // deleted by the daily matched-retention cron so the Matched Jobs view stays fresh. 0 disables.
  matchedRetentionDays: Math.max(0, Number(process.env.RETENTION_MATCHED_DAYS ?? 14)),
  // SerpApi Google Jobs (budgeted web-search provider). Disabled when empty.
  serpApiKey: (process.env.SERPAPI_API_KEY ?? "").trim(),
  // Brave Search API (budgeted web discovery -> crawl). Disabled when empty.
  braveSearchKey: (process.env.BRAVE_SEARCH_API_KEY ?? "").trim(),
  chatContextCharBudget: Math.max(6000, Number(process.env.CHAT_CONTEXT_CHAR_BUDGET ?? 12000)),

  // Optional in-process reply cache, keyed on the user + the fully assembled
  // prompt (which already includes retrieved memory context). Identical repeated
  // turns skip the model call. Single-replica only, like the fair-share slots.
  aiCacheEnabled: bool("AI_CACHE_ENABLED", true),
  aiCacheTtlMs: Number(process.env.AI_CACHE_TTL_MS ?? 600000),
  aiCacheMaxEntries: Number(process.env.AI_CACHE_MAX_ENTRIES ?? 200),

  // Local semantic memory (pgvector). Requires an explicit embedding model.
  // Disabled => chat behaves exactly as before.
  memoryEnabled: requestedMemoryEnabled && Boolean(configuredEmbedModel) && embedBackendAvailable,
  memoryTopK: Number(process.env.MEMORY_TOP_K ?? 5),
  // Cosine-similarity floor for retrieval; adjust per embedding model.
  memoryMinScore: Number(process.env.MEMORY_MIN_SCORE ?? 0.6),
  embedBackend: configuredEmbedBackend,
  ollamaEmbedModel: configuredOllamaEmbedModel,
  llamaCppEmbedModel: configuredLlamaCppEmbedModel,
  embeddingModel: configuredEmbedModel,
  // Dimensions of OLLAMA_EMBED_MODEL output.
  embeddingDimensions: Number(process.env.EMBEDDING_DIMENSIONS ?? 768),
  // Task-instruction prefixes for embedding models that need them.
  embedDocumentPrefix: process.env.EMBED_DOCUMENT_PREFIX ?? "",
  embedQueryPrefix: process.env.EMBED_QUERY_PREFIX ?? "",

  crawlerServiceUrl: process.env.CRAWLER_SERVICE_URL ?? "http://sage-crawler:4200",
  userCrawlerServiceUrlTemplate: process.env.USER_CRAWLER_SERVICE_URL_TEMPLATE ?? "",
  crawlerCronToken: secret("CRAWLER_CRON_TOKEN", "local-crawler-cron-token"),

  // Local/cloud router. Cloud is opt-in; the actual cloud API key lives only in
  // the ai-gateway, so the API decides routes without ever holding the secret.
  cloudFallbackEnabled: bool("CLOUD_FALLBACK_ENABLED", false),
  routerMode: process.env.ROUTER_MODE ?? "local_first",
  // Prompts longer than this many characters are treated as "complex" and
  // routed to cloud when cloud is enabled.
  routerCloudCharThreshold: Number(process.env.ROUTER_CLOUD_CHAR_THRESHOLD ?? 4000),

  // Comma-separated list of allowed CORS origins. Empty (default) reflects the
  // request origin, which is convenient for local-first single-origin use.
  corsAllowedOrigins: (process.env.CORS_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean),

  // When true, the SSRF guard blocks requests to private/loopback addresses.
  // Disabled by default for local-first use where host.docker.internal is valid.
  blockPrivateNetworkFetches: bool("BLOCK_PRIVATE_NETWORK_FETCHES", false)
} as const;
