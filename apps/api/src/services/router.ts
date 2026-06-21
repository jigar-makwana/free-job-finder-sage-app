import { config } from "../config.js";
import {
  aiChat,
  aiChatStream,
  withFairAiSlot,
  type ChatBackend,
  type ChatMessage,
  type CloudConnection
} from "../lib/ai.js";
import { localChatModel, resolveLocalBackend, type LocalAiBackend } from "../lib/localAi.js";
import { isSensitiveText } from "../lib/sensitive.js";

export type RouteDecision = { route: ChatBackend; reason: string };
export type RoutedReply = {
  reply: string;
  route: ChatBackend;
  reason: string;
  localBackend?: LocalAiBackend;
  localModel?: string;
  cached?: boolean;
  memoryUsed?: boolean;
  memoryCount?: number;
  savedMemoryCount?: number;
};

export type RouteOptions = {
  cloudAvailable: boolean;
  charThreshold: number;
  // The user explicitly picked a cloud model for this message.
  forceCloud?: boolean;
  // The user explicitly picked a local backend for this message.
  forceLocal?: boolean;
};

// Explicit user request for heavier reasoning.
const DEEP_REASONING_PATTERN =
  /\b(think (hard|harder|deeply|step by step)|deep(er)? (reasoning|analysis)|reason (carefully|step by step)|chain[- ]of[- ]thought|analyze in depth)\b|\[cloud\]/i;

export function isSensitive(message: string): boolean {
  return isSensitiveText(message);
}

export function wantsDeepReasoning(message: string): boolean {
  return DEEP_REASONING_PATTERN.test(message);
}

/**
 * Decide the initial backend for a prompt (before any model call). Pure and
 * unit-testable. Runtime failures are handled separately in {@link routedChat}.
 */
export function decideRoute(message: string, options: RouteOptions): RouteDecision {
  if (isSensitive(message)) {
    return { route: "local", reason: "sensitive_content_stays_local" };
  }
  if (options.forceLocal) {
    return { route: "local", reason: "user_selected_local_model" };
  }
  if (!options.cloudAvailable) {
    return { route: "local", reason: "cloud_fallback_disabled" };
  }
  if (options.forceCloud) {
    return { route: "cloud", reason: "user_selected_cloud_model" };
  }
  if (wantsDeepReasoning(message)) {
    return { route: "cloud", reason: "explicit_deep_reasoning" };
  }
  if (message.length > options.charThreshold) {
    return { route: "cloud", reason: "long_or_complex_prompt" };
  }
  return { route: "local", reason: "local_first_default" };
}

function logRoute(
  route: ChatBackend,
  reason: string,
  latencyMs: number,
  localBackend?: LocalAiBackend,
  localModel?: string
): void {
  // Structured, content-free: never log prompt text or secrets.
  console.log(
    JSON.stringify({
      event: "ai_route",
      route,
      reason,
      latencyMs,
      ...(route === "local" ? { localBackend, model: localModel } : {})
    })
  );
}

/** Content-free streaming metrics: time-to-first-token and output rate. */
function logRouteStream(
  route: ChatBackend,
  reason: string,
  latencyMs: number,
  ttftMs: number,
  outChunks: number,
  localBackend?: LocalAiBackend,
  localModel?: string
): void {
  const genMs = Math.max(1, latencyMs - Math.max(0, ttftMs));
  const chunksPerSec = Number(((outChunks / genMs) * 1000).toFixed(1));
  console.log(
    JSON.stringify({
      event: "ai_route",
      route,
      reason,
      latencyMs,
      ttftMs: ttftMs >= 0 ? ttftMs : null,
      outChunks,
      chunksPerSec,
      ...(route === "local" ? { localBackend, model: localModel } : {})
    })
  );
}

function callBackend(
  userId: string,
  messages: ChatMessage[],
  backend: ChatBackend,
  localBackend: LocalAiBackend,
  connection?: CloudConnection | null
): Promise<string> {
  // Only the local model consumes the fair-share GPU slots.
  return backend === "local"
    ? withFairAiSlot(userId, () => aiChat(messages, "local", undefined, localBackend))
    : aiChat(messages, "cloud", connection ?? undefined);
}

/**
 * Route a chat request to local or cloud, with symmetric runtime fallback:
 * a failed local call retries on cloud (when available and not sensitive), and
 * a failed cloud call retries on local.
 *
 * `cloudConnection` is the user's BYO provider (explicit pick or their default);
 * cloud is only available when one is present. `forceCloud` is set when the user
 * explicitly selected a cloud model for this message.
 */
export async function routedChat(
  userId: string,
  messages: ChatMessage[],
  userMessage: string,
  cloudConnection?: CloudConnection | null,
  forceCloud = false,
  localBackend?: LocalAiBackend,
  forceLocal = false
): Promise<RoutedReply> {
  const effectiveLocalBackend = resolveLocalBackend(localBackend);
  const effectiveLocalModel = localChatModel(effectiveLocalBackend);
  const cloudAvailable = Boolean(cloudConnection);
  const decision = decideRoute(userMessage, {
    cloudAvailable,
    charThreshold: config.routerCloudCharThreshold,
    forceCloud,
    forceLocal
  });

  const started = Date.now();
  try {
    const reply = await callBackend(
      userId,
      messages,
      decision.route,
      effectiveLocalBackend,
      cloudConnection
    );
    logRoute(
      decision.route,
      decision.reason,
      Date.now() - started,
      effectiveLocalBackend,
      effectiveLocalModel
    );
    return {
      reply,
      route: decision.route,
      reason: decision.reason,
      ...(decision.route === "local"
        ? { localBackend: effectiveLocalBackend, localModel: effectiveLocalModel }
        : {})
    };
  } catch (error) {
    const canFallbackToCloud =
      decision.route === "local" && cloudAvailable && !isSensitive(userMessage) && !forceLocal;
    const fallback: ChatBackend | null =
      canFallbackToCloud ? "cloud" : decision.route === "cloud" ? "local" : null;

    if (!fallback) {
      throw error;
    }

    const reason =
      fallback === "cloud" ? "local_failed_fallback_cloud" : "cloud_failed_fallback_local";
    const fallbackStarted = Date.now();
    const reply = await callBackend(userId, messages, fallback, effectiveLocalBackend, cloudConnection);
    logRoute(
      fallback,
      reason,
      Date.now() - fallbackStarted,
      effectiveLocalBackend,
      effectiveLocalModel
    );
    return {
      reply,
      route: fallback,
      reason,
      ...(fallback === "local"
        ? { localBackend: effectiveLocalBackend, localModel: effectiveLocalModel }
        : {})
    };
  }
}

function streamBackend(
  userId: string,
  messages: ChatMessage[],
  backend: ChatBackend,
  localBackend: LocalAiBackend,
  onToken: (delta: string) => void,
  connection?: CloudConnection | null,
  reasoning = false
): Promise<string> {
  // Local streaming holds a fair-share GPU slot for the whole stream.
  return backend === "local"
    ? withFairAiSlot(userId, () =>
        aiChatStream(messages, "local", onToken, undefined, localBackend, { reasoning })
      )
    : aiChatStream(messages, "cloud", onToken, connection ?? undefined);
}

export type StreamedReply = {
  reply: string;
  route: ChatBackend;
  reason: string;
  localBackend?: LocalAiBackend;
  localModel?: string;
};

/**
 * Streaming counterpart to {@link routedChat}. Calls `onToken` per delta and
 * resolves with the full reply plus the chosen route. Fallback to the other
 * backend only happens if the primary fails *before emitting any token* — once
 * the user has seen output we surface the error rather than re-streaming.
 */
export async function routedChatStream(
  userId: string,
  messages: ChatMessage[],
  userMessage: string,
  onToken: (delta: string) => void,
  cloudConnection?: CloudConnection | null,
  forceCloud = false,
  localBackend?: LocalAiBackend,
  forceLocal = false,
  reasoning = false
): Promise<StreamedReply> {
  const effectiveLocalBackend = resolveLocalBackend(localBackend);
  const effectiveLocalModel = localChatModel(effectiveLocalBackend);
  const cloudAvailable = Boolean(cloudConnection);
  const decision = decideRoute(userMessage, {
    cloudAvailable,
    charThreshold: config.routerCloudCharThreshold,
    forceCloud,
    forceLocal
  });

  let emitted = false;
  let attemptStarted = Date.now();
  let ttftMs = -1;
  let outChunks = 0;
  const track = (delta: string) => {
    emitted = true;
    outChunks += 1;
    if (ttftMs < 0) ttftMs = Date.now() - attemptStarted;
    onToken(delta);
  };

  try {
    const reply = await streamBackend(
      userId,
      messages,
      decision.route,
      effectiveLocalBackend,
      track,
      cloudConnection,
      reasoning
    );
    logRouteStream(
      decision.route,
      decision.reason,
      Date.now() - attemptStarted,
      ttftMs,
      outChunks,
      effectiveLocalBackend,
      effectiveLocalModel
    );
    return {
      reply,
      route: decision.route,
      reason: decision.reason,
      ...(decision.route === "local"
        ? { localBackend: effectiveLocalBackend, localModel: effectiveLocalModel }
        : {})
    };
  } catch (error) {
    // Never fall back mid-stream: the client has already rendered partial text.
    const canFallbackToCloud =
      decision.route === "local" && cloudAvailable && !isSensitive(userMessage) && !forceLocal;
    const fallback: ChatBackend | null =
      canFallbackToCloud ? "cloud" : decision.route === "cloud" ? "local" : null;

    if (emitted || !fallback) {
      throw error;
    }

    const reason =
      fallback === "cloud" ? "local_failed_fallback_cloud" : "cloud_failed_fallback_local";
    attemptStarted = Date.now();
    ttftMs = -1;
    outChunks = 0;
    const reply = await streamBackend(
      userId,
      messages,
      fallback,
      effectiveLocalBackend,
      track,
      cloudConnection
    );
    logRouteStream(
      fallback,
      reason,
      Date.now() - attemptStarted,
      ttftMs,
      outChunks,
      effectiveLocalBackend,
      effectiveLocalModel
    );
    return {
      reply,
      route: fallback,
      reason,
      ...(fallback === "local"
        ? { localBackend: effectiveLocalBackend, localModel: effectiveLocalModel }
        : {})
    };
  }
}
