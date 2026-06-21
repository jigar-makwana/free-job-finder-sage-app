import { createHash } from "node:crypto";
import { config } from "../config.js";
import type { ChatBackend, ChatMessage } from "../lib/ai.js";
import type { LocalAiBackend } from "../lib/localAi.js";

/**
 * A tiny in-process reply cache. Keyed on the user, the fully assembled prompt,
 * and the selected model/backend context, so a hit means the exact same request
 * in the exact same context. Entries expire by TTL; the map is capped with FIFO
 * eviction. State is in-process, matching the single-replica API.
 */
type CacheEntry = {
  reply: string;
  route: ChatBackend;
  reason: string;
  localBackend?: LocalAiBackend;
  localModel?: string;
  expiresAt: number;
};

export type CacheContext = {
  localBackend: LocalAiBackend;
  localModel: string;
  cloudConnectionId?: string;
  cloudModel?: string;
  forceCloud?: boolean;
  forceLocal?: boolean;
  reasoning?: boolean;
};

const store = new Map<string, CacheEntry>();

/** Deterministic key from the user id, assembled messages, and model selection context. */
export function cacheKey(userId: string, messages: ChatMessage[], context: CacheContext): string {
  return createHash("sha256")
    .update(userId)
    .update("\0")
    .update(JSON.stringify(messages))
    .update("\0")
    .update(JSON.stringify(context))
    .digest("hex");
}

export function getCachedReply(key: string): CacheEntry | null {
  if (!config.aiCacheEnabled) return null;
  const hit = store.get(key);
  if (!hit) return null;
  if (hit.expiresAt <= Date.now()) {
    store.delete(key);
    return null;
  }
  return hit;
}

export function setCachedReply(
  key: string,
  value: {
    reply: string;
    route: ChatBackend;
    reason: string;
    localBackend?: LocalAiBackend;
    localModel?: string;
  }
): void {
  if (!config.aiCacheEnabled || !value.reply) return;
  if (store.size >= config.aiCacheMaxEntries) {
    const oldest = store.keys().next().value;
    if (oldest !== undefined) store.delete(oldest);
  }
  store.set(key, { ...value, expiresAt: Date.now() + config.aiCacheTtlMs });
}

/** Test/diagnostics helper: clear all cached entries. */
export function clearReplyCache(): void {
  store.clear();
}
