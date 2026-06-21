import { config } from "../config.js";
import { countActiveUsers } from "../services/activity.js";
import {
  localChatModel,
  resolveEmbeddingConfig,
  resolveLocalBackend,
  type LocalAiBackend
} from "./localAi.js";

export type ChatMessage = { role: "system" | "user" | "assistant"; content: string };

/**
 * Per-user fair-share throttle for AI calls.
 *
 * NOTE: this state is in-process, so it only enforces correctly while the API
 * runs as a single replica (the current k8s deployment). To scale the API
 * horizontally, replace this with a distributed semaphore (e.g. Redis or
 * Postgres advisory locks).
 */
const aiSlotsByUser = new Map<string, number>();
const aiWaiters: Array<() => void> = [];

function wakeNextWaiter(): void {
  aiWaiters.shift()?.();
}

export async function withFairAiSlot<T>(userId: string, run: () => Promise<T>): Promise<T> {
  for (;;) {
    const activeUsers = Math.max(1, await countActiveUsers());
    const userSlots = aiSlotsByUser.get(userId) ?? 0;
    const perUserCapacity = Math.max(1, Math.floor(config.aiTotalCapacity / activeUsers));

    if (userSlots < perUserCapacity) {
      aiSlotsByUser.set(userId, userSlots + 1);
      break;
    }
    await new Promise<void>((resolve) => aiWaiters.push(resolve));
  }

  try {
    return await run();
  } finally {
    const current = aiSlotsByUser.get(userId) ?? 1;
    if (current <= 1) {
      aiSlotsByUser.delete(userId);
    } else {
      aiSlotsByUser.set(userId, current - 1);
    }
    wakeNextWaiter();
  }
}

async function callGateway(body: Record<string, unknown>): Promise<string> {
  const response = await fetch(`${config.aiGatewayUrl}/v1/chat`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-ai-gateway-token": config.aiGatewayToken
    },
    body: JSON.stringify(body)
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`AI gateway request failed: ${response.status} ${text}`);
  }

  const data = (await response.json()) as { reply?: string };
  const content = data.reply?.trim();
  if (!content) {
    throw new Error("AI gateway returned an empty response");
  }
  return content;
}

export type ChatBackend = "local" | "cloud";

/**
 * A per-user cloud provider connection forwarded inline to the gateway. The key
 * is decrypted by the API just before the call and never persisted in plaintext.
 */
export type CloudConnection = { baseUrl: string; apiKey: string; model: string };

function buildLocalChatBody(
  messages: ChatMessage[],
  localBackend?: LocalAiBackend,
  jsonMode = false,
  reasoning = false
): Record<string, unknown> {
  const backend = resolveLocalBackend(localBackend);
  return {
    model: localChatModel(backend),
    backend: "local",
    localBackend: backend,
    messages,
    ...(jsonMode ? { jsonMode: true } : {}),
    ...(reasoning ? { reasoning: true } : {}),
    ...(backend === "ollama" ? { options: { num_ctx: config.ollamaNumCtx } } : {})
  };
}

function buildCloudChatBody(
  messages: ChatMessage[],
  connection?: CloudConnection
): Record<string, unknown> {
  return {
    // Required by the gateway schema; the gateway ignores this placeholder when
    // it uses its own globally configured cloud backend.
    model: connection?.model ?? localChatModel(),
    backend: "cloud",
    messages,
    ...(connection ? { connection } : {})
  };
}

/**
 * Send a chat completion through the AI gateway. `backend` selects a local
 * edge model (Ollama or llama.cpp) or a cloud provider. When `connection` is
 * supplied for a cloud call, the gateway uses that inline connection (the
 * user's BYO provider) instead of its globally configured cloud backend.
 */
export function aiChat(
  messages: ChatMessage[],
  backend: ChatBackend = "local",
  connection?: CloudConnection,
  localBackend?: LocalAiBackend
): Promise<string> {
  return backend === "cloud"
    ? callGateway(buildCloudChatBody(messages, connection))
    : callGateway(buildLocalChatBody(messages, localBackend));
}

/**
 * Validate a cloud connection by issuing a tiny chat call through the gateway.
 * Throws if the provider rejects the request (bad key, model, or base URL).
 */
export async function pingCloudConnection(connection: CloudConnection): Promise<void> {
  await aiChat([{ role: "user", content: "ping" }], "cloud", connection);
}

type StreamFrame = { delta?: string; reasoning?: string; done?: boolean; error?: string };

/** Parse the gateway's newline-delimited JSON stream, one object per line. */
async function readGatewayStream(
  body: ReadableStream<Uint8Array>,
  onFrame: (frame: StreamFrame) => void
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let index: number;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line) onFrame(JSON.parse(line) as StreamFrame);
      }
    }
    const tail = buffer.trim();
    if (tail) onFrame(JSON.parse(tail) as StreamFrame);
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

/**
 * Stream a chat completion through the gateway, invoking `onToken` for each
 * delta and resolving with the full assembled reply. Mirrors {@link aiChat} but
 * uses the gateway's streaming endpoint.
 */
export async function aiChatStream(
  messages: ChatMessage[],
  backend: ChatBackend,
  onToken: (delta: string) => void,
  connection?: CloudConnection,
  localBackend?: LocalAiBackend,
  opts?: { reasoning?: boolean; onReasoning?: (delta: string) => void }
): Promise<string> {
  const response = await fetch(`${config.aiGatewayUrl}/v1/chat/stream`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-ai-gateway-token": config.aiGatewayToken
    },
    body: JSON.stringify(
      backend === "cloud"
        ? buildCloudChatBody(messages, connection)
        : buildLocalChatBody(messages, localBackend, false, Boolean(opts?.reasoning))
    )
  });

  if (!response.ok || !response.body) {
    const text = await response.text().catch(() => "");
    throw new Error(`AI gateway stream failed: ${response.status} ${text}`);
  }

  let full = "";
  await readGatewayStream(response.body, (frame) => {
    if (frame.error) throw new Error(frame.error);
    if (frame.reasoning) opts?.onReasoning?.(frame.reasoning);
    if (frame.delta) {
      full += frame.delta;
      onToken(frame.delta);
    }
  });

  if (!full.trim()) {
    throw new Error("AI gateway returned an empty stream");
  }
  return full;
}

/**
 * Send a chat request constrained to JSON output (for structured extraction).
 * With `connection`, routes to that cloud provider; otherwise the local model.
 */
export function aiChatJson(
  messages: ChatMessage[],
  connection?: CloudConnection,
  localBackend?: LocalAiBackend
): Promise<string> {
  if (connection) {
    return callGateway({
      model: connection.model,
      backend: "cloud",
      jsonMode: true,
      messages,
      connection
    });
  }
  return callGateway(buildLocalChatBody(messages, localBackend, true));
}

/** Embed a single text via the gateway's embeddings endpoint. */
export async function aiEmbed(input: string): Promise<number[]> {
  const { backend, model } = resolveEmbeddingConfig();

  const response = await fetch(`${config.aiGatewayUrl}/v1/embeddings`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-ai-gateway-token": config.aiGatewayToken
    },
    body: JSON.stringify({ model, input, localBackend: backend })
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`AI gateway embeddings failed: ${response.status} ${text}`);
  }

  const data = (await response.json()) as { embedding?: number[] };
  if (!Array.isArray(data.embedding) || data.embedding.length === 0) {
    throw new Error("AI gateway returned an empty embedding");
  }
  return data.embedding;
}

/** Format a numeric vector as a pgvector text literal: `[0.1,0.2,...]`. */
export function toVectorLiteral(embedding: number[]): string {
  return `[${embedding.join(",")}]`;
}
