import { afterEach, describe, expect, it, vi } from "vitest";
import { cacheKey, clearReplyCache, getCachedReply, setCachedReply } from "./aiCache.js";
import type { ChatMessage } from "../lib/ai.js";

const messages: ChatMessage[] = [
  { role: "system", content: "system prompt" },
  { role: "user", content: "summarize my pipeline" }
];
const context = {
  localBackend: "ollama" as const,
  localModel: "gemma4:e4b"
};

afterEach(() => {
  clearReplyCache();
  vi.useRealTimers();
});

describe("aiCache", () => {
  it("derives a deterministic key that is scoped per user, prompt, and model context", () => {
    const a = cacheKey("user-1", messages, context);
    expect(cacheKey("user-1", messages, context)).toBe(a);
    expect(cacheKey("user-2", messages, context)).not.toBe(a);
    expect(cacheKey("user-1", [{ role: "user", content: "different" }], context)).not.toBe(a);
    expect(
      cacheKey("user-1", messages, { ...context, localBackend: "llama_cpp", localModel: "phi-3" })
    ).not.toBe(a);
  });

  it("returns null on a miss and the stored value on a hit", () => {
    const key = cacheKey("user-1", messages, context);
    expect(getCachedReply(key)).toBeNull();
    setCachedReply(key, { reply: "hello", route: "local", reason: "local_first_default" });
    expect(getCachedReply(key)?.reply).toBe("hello");
  });

  it("does not store empty replies", () => {
    const key = cacheKey("user-1", messages, context);
    setCachedReply(key, { reply: "", route: "local", reason: "local_first_default" });
    expect(getCachedReply(key)).toBeNull();
  });

  it("expires entries after the TTL", () => {
    vi.useFakeTimers();
    const key = cacheKey("user-1", messages, context);
    setCachedReply(key, { reply: "hello", route: "local", reason: "local_first_default" });
    expect(getCachedReply(key)?.reply).toBe("hello");
    // Default TTL is 10 minutes; jump past it.
    vi.advanceTimersByTime(11 * 60 * 1000);
    expect(getCachedReply(key)).toBeNull();
  });
});
