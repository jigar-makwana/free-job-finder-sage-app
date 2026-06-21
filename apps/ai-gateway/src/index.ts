import { createHash, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import net from "node:net";
import express from "express";
import { z } from "zod";

type LocalBackend = "ollama" | "llama_cpp";
type ChatMessage = { role: "system" | "user" | "assistant"; content: string };
type CloudConnection = { baseUrl: string; apiKey: string; model: string };

const app = express();
app.disable("x-powered-by");

/** Constant-time bearer check for the shared gateway token (SHA-256'd so the
 * comparison is fixed-length and does not leak length via timing). */
function gatewayTokenMatches(incoming: string | undefined): boolean {
  if (!incoming) return false;
  const a = createHash("sha256").update(incoming).digest();
  const b = createHash("sha256").update(gatewayToken).digest();
  return timingSafeEqual(a, b);
}

const port = Number(process.env.PORT ?? 4100);
const gatewayToken = process.env.AI_GATEWAY_TOKEN ?? "local-ai-gateway-token";
const defaultLocalBackend = parseLocalBackend((process.env.LOCAL_AI_BACKEND ?? "ollama").trim());

const ollamaBaseUrl = (process.env.OLLAMA_BASE_URL ?? "http://host.docker.internal:11434")
  .trim()
  .replace(/\/$/, "");
const ollamaModel = (process.env.OLLAMA_MODEL ?? "gemma4:e4b").trim();
const ollamaEmbedModel = (process.env.OLLAMA_EMBED_MODEL ?? "").trim();
const ollamaEnabled = Boolean(ollamaModel);

// Keep the Ollama model resident so the first request after idle does not pay
// a multi-minute cold load. "-1" keeps it loaded indefinitely; a plain integer
// is seconds; any other value is passed through as an Ollama duration string.
const keepAliveRaw = process.env.OLLAMA_KEEP_ALIVE ?? "-1";
const keepAlive: number | string = /^-?\d+$/.test(keepAliveRaw)
  ? Number(keepAliveRaw)
  : keepAliveRaw;
const warmupNumCtx = Number(process.env.OLLAMA_NUM_CTX ?? 8192);
const embedNumGpu = Number(process.env.OLLAMA_EMBED_NUM_GPU ?? 0);
const embedOptions = { num_gpu: embedNumGpu };

const llamaCppBaseUrl = (process.env.LLAMA_CPP_BASE_URL ?? "").trim().replace(/\/$/, "");
const llamaCppModel = (process.env.LLAMA_CPP_MODEL ?? "").trim();
const llamaCppEmbedModel = (process.env.LLAMA_CPP_EMBED_MODEL ?? "").trim();
const llamaCppApiKey = process.env.LLAMA_CPP_API_KEY ?? "";
const llamaCppEnabled = Boolean(llamaCppBaseUrl && llamaCppModel);

if (!ollamaEnabled && !llamaCppEnabled) {
  throw new Error("At least one local AI backend must be configured (Ollama or llama.cpp)");
}
if (defaultLocalBackend === "ollama" && !ollamaEnabled) {
  throw new Error("LOCAL_AI_BACKEND=ollama but OLLAMA_MODEL is not configured");
}
if (defaultLocalBackend === "llama_cpp" && !llamaCppEnabled) {
  throw new Error(
    "LOCAL_AI_BACKEND=llama_cpp but LLAMA_CPP_BASE_URL or LLAMA_CPP_MODEL is not configured"
  );
}

// Optional cloud backend (OpenAI-compatible Chat Completions). The key lives
// only here, never in the API service. Disabled unless fully configured.
const cloudFallbackEnabled = ["1", "true", "yes", "on"].includes(
  (process.env.CLOUD_FALLBACK_ENABLED ?? "").toLowerCase()
);
const cloudApiBase = (process.env.CLOUD_API_BASE ?? "").replace(/\/$/, "");
const cloudApiKey = process.env.CLOUD_API_KEY ?? "";
const cloudModel = process.env.CLOUD_MODEL ?? "";
const cloudConfigured = cloudFallbackEnabled && Boolean(cloudApiBase && cloudApiKey && cloudModel);

const localBackendSchema = z.enum(["ollama", "llama_cpp"]);
const embeddingsSchema = z.object({
  model: z.string().min(1),
  input: z.string().min(1),
  localBackend: localBackendSchema.optional()
});

const connectionSchema = z.object({
  baseUrl: z.string().url(),
  apiKey: z.string().min(1),
  model: z.string().min(1)
});

const chatSchema = z.object({
  model: z.string().min(1),
  backend: z.enum(["local", "cloud"]).default("local"),
  localBackend: localBackendSchema.optional(),
  messages: z.array(
    z.object({
      role: z.enum(["system", "user", "assistant"]),
      content: z.string().min(1)
    })
  ),
  jsonMode: z.boolean().optional(),
  // Opt-in chain-of-thought (llama.cpp Gemma). Default off keeps review/JD/resume + normal
  // chat fast; only set true for an explicit "deeper reasoning" chat request.
  reasoning: z.boolean().optional(),
  connection: connectionSchema.optional(),
  options: z
    .object({
      num_ctx: z.number().int().positive().optional()
    })
    .passthrough()
    .optional()
});

app.use(express.json({ limit: "10mb" }));

function parseLocalBackend(value: string): LocalBackend {
  if (value === "ollama" || value === "llama_cpp") {
    return value;
  }
  throw new Error(`Invalid local backend: ${value}`);
}

function enabledLocalBackends(): LocalBackend[] {
  const list: LocalBackend[] = [];
  if (ollamaEnabled) list.push("ollama");
  if (llamaCppEnabled) list.push("llama_cpp");
  return list;
}

/**
 * Ordered list of local backends to try for one request: the requested (or
 * default) backend first, then any other configured backend as a fallback.
 *
 * This is what lets you stop one local runtime to free the GPU — e.g. stop the
 * Ollama container and keep using llama.cpp, or vice versa — without the chat
 * failing. A backend that is down simply throws on fetch and we move to the
 * next. If the requested backend is not configured at all, we fall through to
 * whatever is.
 */
function localBackendOrder(requested?: LocalBackend): LocalBackend[] {
  const preferred = requested ?? defaultLocalBackend;
  const enabled = enabledLocalBackends();
  const ordered = enabled.filter((backend) => backend === preferred);
  for (const backend of enabled) {
    if (!ordered.includes(backend)) ordered.push(backend);
  }
  return ordered;
}

function localModel(backend: LocalBackend, requestedModel?: string): string {
  const trimmed = (requestedModel ?? "").trim();
  if (trimmed) return trimmed;
  return backend === "llama_cpp" ? llamaCppModel : ollamaModel;
}

function openAiHeaders(apiKey?: string): HeadersInit {
  return {
    "Content-Type": "application/json",
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {})
  };
}

function isPrivateAddress(address: string): boolean {
  if (net.isIPv4(address)) {
    const [a, b] = address.split(".").map(Number);
    if (a === 10) return true;
    if (a === 127) return true;
    if (a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }

  const lower = address.toLowerCase();
  if (lower === "::1" || lower === "::") return true;
  if (/^fe[89ab]/.test(lower)) return true;
  if (lower.startsWith("fc") || lower.startsWith("fd")) return true;
  if (lower.startsWith("::ffff:")) return isPrivateAddress(lower.slice(7));
  return false;
}

async function assertPublicCloudBaseUrl(rawBaseUrl: string): Promise<string> {
  const parsed = new URL(rawBaseUrl);
  if (parsed.protocol !== "https:") {
    throw new Error("Cloud connection base URL must use https");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Cloud connection base URL must not include credentials");
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (hostname === "localhost" || hostname.endsWith(".localhost")) {
    throw new Error("Cloud connection base URL must use a public host");
  }

  const addresses = net.isIP(hostname)
    ? [hostname]
    : (await lookup(hostname, { all: true })).map((entry) => entry.address);
  for (const address of addresses) {
    if (isPrivateAddress(address)) {
      throw new Error(`Blocked cloud connection to private address (${address})`);
    }
  }

  return rawBaseUrl.replace(/\/+$/, "");
}

async function callOpenAiCompatibleChat(
  baseUrl: string,
  apiKey: string | undefined,
  model: string,
  messages: ChatMessage[],
  jsonMode: boolean,
  allowJsonModeRetry = false,
  requirePublicBaseUrl = false,
  chatTemplateKwargs?: Record<string, unknown>
): Promise<string> {
  const safeBaseUrl = requirePublicBaseUrl
    ? await assertPublicCloudBaseUrl(baseUrl)
    : baseUrl.replace(/\/+$/, "");
  const buildBody = (includeResponseFormat: boolean) => ({
    model,
    messages,
    stream: false,
    ...(jsonMode && includeResponseFormat ? { response_format: { type: "json_object" } } : {}),
    // llama.cpp-only: toggle Gemma's chain-of-thought per request (cloud omits this).
    ...(chatTemplateKwargs ? { chat_template_kwargs: chatTemplateKwargs } : {})
  });

  let response = await fetch(`${safeBaseUrl}/chat/completions`, {
    method: "POST",
    headers: openAiHeaders(apiKey),
    body: JSON.stringify(buildBody(true))
  });

  if (!response.ok && jsonMode && allowJsonModeRetry) {
    response = await fetch(`${safeBaseUrl}/chat/completions`, {
      method: "POST",
      headers: openAiHeaders(apiKey),
      body: JSON.stringify(buildBody(false))
    });
  }

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`OpenAI-compatible provider failed: ${response.status} ${text}`);
  }

  const payload = (await response.json()) as {
    choices?: Array<{ message?: { content?: string; reasoning_content?: string } }>;
  };
  // When reasoning is enabled, some llama.cpp/Gemma builds return the answer in
  // `reasoning_content` and leave `content` empty — fall back so we never return a blank
  // answer. With reasoning OFF (the default), `content` is present so this is a no-op.
  const msg = payload.choices?.[0]?.message;
  return (msg?.content?.trim() || msg?.reasoning_content?.trim() || "");
}

async function callCloud(
  messages: ChatMessage[],
  jsonMode: boolean,
  conn?: CloudConnection
): Promise<string> {
  return callOpenAiCompatibleChat(
    (conn ? conn.baseUrl : cloudApiBase).replace(/\/$/, ""),
    conn ? conn.apiKey : cloudApiKey,
    conn ? conn.model : cloudModel,
    messages,
    jsonMode,
    false,
    Boolean(conn)
  );
}

async function callOllamaChat(body: z.infer<typeof chatSchema>): Promise<string> {
  const response = await fetch(`${ollamaBaseUrl}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: body.model,
      stream: false,
      format: body.jsonMode ? "json" : undefined,
      messages: body.messages,
      options: body.options,
      keep_alive: keepAlive
    })
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(text || "Ollama failure");
  }

  const payload = (await response.json()) as {
    message?: { content?: string; reasoning_content?: string };
  };
  // See callOpenAiCompatibleChat: never return blank when reasoning fills reasoning_content.
  return (payload.message?.content?.trim() || payload.message?.reasoning_content?.trim() || "");
}

async function callLlamaCppChat(body: z.infer<typeof chatSchema>): Promise<string> {
  return callOpenAiCompatibleChat(
    llamaCppBaseUrl,
    llamaCppApiKey || undefined,
    localModel("llama_cpp", body.model),
    body.messages,
    Boolean(body.jsonMode),
    true,
    false,
    // Reasoning off by default (fast); on only for an explicit reasoning chat request.
    { enable_thinking: Boolean(body.reasoning) }
  );
}

async function callOllamaEmbeddings(model: string, input: string): Promise<number[]> {
  const response = await fetch(`${ollamaBaseUrl}/api/embeddings`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      prompt: input,
      options: embedOptions,
      keep_alive: keepAlive
    })
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(text || "Ollama embeddings failure");
  }

  const payload = (await response.json()) as { embedding?: number[] };
  if (!Array.isArray(payload.embedding) || payload.embedding.length === 0) {
    throw new Error("Ollama returned empty embedding");
  }
  return payload.embedding;
}

async function callLlamaCppEmbeddings(model: string, input: string): Promise<number[]> {
  const response = await fetch(`${llamaCppBaseUrl}/embeddings`, {
    method: "POST",
    headers: openAiHeaders(llamaCppApiKey || undefined),
    body: JSON.stringify({ model, input })
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(text || "llama.cpp embeddings failure");
  }

  const payload = (await response.json()) as { data?: Array<{ embedding?: number[] }> };
  const embedding = payload.data?.[0]?.embedding;
  if (!Array.isArray(embedding) || embedding.length === 0) {
    throw new Error("llama.cpp returned empty embedding");
  }
  return embedding;
}

/** Read a web ReadableStream line by line (handles partial chunks). */
async function readLines(
  body: ReadableStream<Uint8Array>,
  onLine: (line: string) => void
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let index: number;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line) onLine(line);
    }
  }
  const tail = buffer.trim();
  if (tail) onLine(tail);
}

app.get("/health", (_req, res) => {
  res.json({
    status: "ok",
    cloud: cloudConfigured ? "configured" : "disabled",
    defaultLocalBackend,
    localBackends: {
      ollama: ollamaEnabled ? "configured" : "disabled",
      llamaCpp: llamaCppEnabled ? "configured" : "disabled"
    }
  });
});

app.post("/v1/embeddings", async (req, res) => {
  const incomingToken = req.header("x-ai-gateway-token");
  if (!gatewayTokenMatches(incomingToken)) {
    return res.status(401).json({ error: "Unauthorized AI request" });
  }

  const parsed = embeddingsSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  const requestedBackend = parsed.data.localBackend ?? defaultLocalBackend;
  // Embedding-capable backends are those with an EMBED model configured — this is
  // independent of whether the backend has a CHAT model (e.g. Ollama can serve
  // embeddings while llama.cpp serves chat). So we do NOT use the chat-gated
  // localBackendOrder here; we try the requested backend first, then the other.
  // A fallback backend uses its own configured embedding model, never the
  // requested model name. NOTE: embedding vectors from different models are not
  // interchangeable in the pgvector store — only rely on fallback if both backends
  // serve the same embedding model.
  const embedOrder: Array<"llama_cpp" | "ollama"> =
    requestedBackend === "llama_cpp" ? ["llama_cpp", "ollama"] : ["ollama", "llama_cpp"];
  const candidates = embedOrder
    .map((backend) => ({
      backend,
      model:
        backend === requestedBackend
          ? parsed.data.model
          : backend === "llama_cpp"
            ? llamaCppEmbedModel
            : ollamaEmbedModel
    }))
    .filter((candidate) => Boolean(candidate.model));

  let lastError = "No local AI backend has an embedding model configured";

  for (const { backend, model } of candidates) {
    try {
      const embedding =
        backend === "llama_cpp"
          ? await callLlamaCppEmbeddings(model, parsed.data.input)
          : await callOllamaEmbeddings(model, parsed.data.input);
      return res.json({ embedding });
    } catch (error) {
      lastError =
        error instanceof Error ? error.message : `${backend} embeddings request failed`;
      console.log(`Local embeddings backend ${backend} failed, trying next if available: ${lastError}`);
    }
  }

  return res.status(503).json({ error: lastError });
});

app.post("/v1/chat", async (req, res) => {
  const incomingToken = req.header("x-ai-gateway-token");
  if (!gatewayTokenMatches(incomingToken)) {
    return res.status(401).json({ error: "Unauthorized AI request" });
  }

  const parsed = chatSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  if (parsed.data.backend === "cloud") {
    const conn = parsed.data.connection;
    if (!conn && !cloudConfigured) {
      return res.status(503).json({ error: "Cloud backend is not configured" });
    }
    try {
      const reply = await callCloud(parsed.data.messages, Boolean(parsed.data.jsonMode), conn);
      if (!reply) {
        return res.status(502).json({ error: "Cloud provider returned empty reply" });
      }
      return res.json({ reply, backend: "cloud" });
    } catch (error) {
      return res.status(503).json({
        error: error instanceof Error ? error.message : "Cloud request failed"
      });
    }
  }

  const requestedBackend = parsed.data.localBackend ?? defaultLocalBackend;
  const order = localBackendOrder(parsed.data.localBackend);
  let lastError = "No local AI backend is available";

  for (const backend of order) {
    // Only the explicitly requested backend keeps the requested model string;
    // a fallback backend uses its own configured model (the requested model
    // name belongs to the other runtime and would not resolve here).
    const model =
      backend === requestedBackend ? localModel(backend, parsed.data.model) : localModel(backend);
    try {
      const reply =
        backend === "llama_cpp"
          ? await callLlamaCppChat({ ...parsed.data, model })
          : await callOllamaChat({ ...parsed.data, model });

      if (!reply) throw new Error(`${backend} returned empty reply`);
      return res.json({ reply, localBackend: backend });
    } catch (error) {
      lastError = error instanceof Error ? error.message : `${backend} request failed`;
      console.log(`Local backend ${backend} failed, trying next if available: ${lastError}`);
    }
  }

  return res.status(503).json({ error: lastError });
});

/**
 * Streaming chat. Emits newline-delimited JSON to the API: `{"delta":"..."}`
 * per token, a terminal `{"done":true}`, or `{"error":"..."}`. Proxies Ollama's
 * NDJSON stream (local) or an OpenAI-compatible SSE stream (cloud / llama.cpp).
 */
app.post("/v1/chat/stream", async (req, res) => {
  const incomingToken = req.header("x-ai-gateway-token");
  if (!gatewayTokenMatches(incomingToken)) {
    return res.status(401).json({ error: "Unauthorized AI request" });
  }

  const parsed = chatSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  res.setHeader("Content-Type", "application/x-ndjson");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();
  const write = (obj: Record<string, unknown>) => res.write(`${JSON.stringify(obj)}\n`);

  try {
    if (parsed.data.backend === "cloud") {
      const conn = parsed.data.connection;
      if (!conn && !cloudConfigured) {
        write({ error: "Cloud backend is not configured" });
        return res.end();
      }
      const base = conn
        ? await assertPublicCloudBaseUrl(conn.baseUrl)
        : cloudApiBase.replace(/\/+$/, "");
      const apiKey = conn ? conn.apiKey : cloudApiKey;
      const model = conn ? conn.model : cloudModel;
      const upstream = await fetch(`${base}/chat/completions`, {
        method: "POST",
        headers: openAiHeaders(apiKey),
        body: JSON.stringify({ model, messages: parsed.data.messages, stream: true })
      });
      if (!upstream.ok || !upstream.body) {
        const text = await upstream.text().catch(() => "");
        write({ error: `Cloud provider failed: ${upstream.status} ${text}` });
        return res.end();
      }
      await readLines(upstream.body, (line) => {
        if (!line.startsWith("data:")) return;
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") return;
        try {
          const json = JSON.parse(payload) as {
            choices?: Array<{ delta?: { content?: string; reasoning_content?: string } }>;
          };
          const d = json.choices?.[0]?.delta;
          const delta = d?.content || d?.reasoning_content;
          if (delta) write({ delta });
        } catch {
          /* ignore non-JSON keepalive lines */
        }
      });
      write({ done: true });
      return res.end();
    }

    const requestedBackend = parsed.data.localBackend ?? defaultLocalBackend;
    const order = localBackendOrder(parsed.data.localBackend);
    // Once we have emitted any token we are committed to that backend — the
    // NDJSON stream is already partly written, so we cannot transparently fall
    // back. Fallback therefore only happens on a connection/setup failure that
    // occurs before the first delta.
    let streamStarted = false;
    let lastError = "No local AI backend is available";

    for (const backend of order) {
      const model =
        backend === requestedBackend ? localModel(backend, parsed.data.model) : localModel(backend);
      try {
        if (backend === "llama_cpp") {
          const upstream = await fetch(`${llamaCppBaseUrl}/chat/completions`, {
            method: "POST",
            headers: openAiHeaders(llamaCppApiKey || undefined),
            body: JSON.stringify({
              model,
              messages: parsed.data.messages,
              stream: true,
              chat_template_kwargs: { enable_thinking: Boolean(parsed.data.reasoning) }
            })
          });
          if (!upstream.ok || !upstream.body) {
            const text = await upstream.text().catch(() => "");
            lastError = `llama.cpp failed: ${upstream.status} ${text}`;
            continue;
          }
          streamStarted = true;
          await readLines(upstream.body, (line) => {
            if (!line.startsWith("data:")) return;
            const payload = line.slice(5).trim();
            if (!payload || payload === "[DONE]") return;
            try {
              const json = JSON.parse(payload) as {
                choices?: Array<{ delta?: { content?: string; reasoning_content?: string } }>;
              };
              const d = json.choices?.[0]?.delta;
              // Stream thinking tokens separately so the UI can show them in a collapsible
              // panel, and the answer tokens as the normal reply.
              if (d?.reasoning_content) write({ reasoning: d.reasoning_content });
              if (d?.content) write({ delta: d.content });
            } catch {
              /* ignore non-JSON keepalive lines */
            }
          });
        } else {
          const upstream = await fetch(`${ollamaBaseUrl}/api/chat`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              model,
              stream: true,
              messages: parsed.data.messages,
              options: parsed.data.options,
              keep_alive: keepAlive
            })
          });
          if (!upstream.ok || !upstream.body) {
            const text = await upstream.text().catch(() => "");
            lastError = `Ollama failure: ${upstream.status} ${text}`;
            continue;
          }
          streamStarted = true;
          await readLines(upstream.body, (line) => {
            try {
              const json = JSON.parse(line) as { message?: { content?: string } };
              const delta = json.message?.content;
              if (delta) write({ delta });
            } catch {
              /* ignore */
            }
          });
        }

        write({ done: true });
        return res.end();
      } catch (error) {
        lastError = error instanceof Error ? error.message : `${backend} stream failed`;
        console.log(`Local stream backend ${backend} failed${streamStarted ? "" : ", trying next if available"}: ${lastError}`);
        if (streamStarted) {
          write({ error: lastError });
          return res.end();
        }
      }
    }

    write({ error: lastError });
    return res.end();
  } catch (error) {
    write({ error: error instanceof Error ? error.message : "AI gateway stream failed" });
    return res.end();
  }
});

/**
 * Pre-load the chat and embedding models so the first real request is warm.
 * Best-effort: failures are logged and never block the gateway from serving.
 */
async function warmup(): Promise<void> {
  const tasks: Array<Promise<void>> = [];

  if (ollamaEnabled) {
    tasks.push(
      fetch(`${ollamaBaseUrl}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: ollamaModel,
          stream: false,
          messages: [{ role: "user", content: "ok" }],
          options: { num_ctx: warmupNumCtx },
          keep_alive: keepAlive
        })
      })
        .then((r) => {
          console.log(`Warmup Ollama chat model ${ollamaModel}: ${r.ok ? "loaded" : `failed ${r.status}`}`);
        })
        .catch((e) => console.log(`Warmup Ollama chat model ${ollamaModel} error: ${e?.message ?? e}`))
    );
  }

  if (ollamaEmbedModel) {
    tasks.push(
      fetch(`${ollamaBaseUrl}/api/embeddings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: ollamaEmbedModel,
          prompt: "ok",
          options: embedOptions,
          keep_alive: keepAlive
        })
      })
        .then((r) => {
          console.log(
            `Warmup Ollama embed model ${ollamaEmbedModel}: ${r.ok ? "loaded" : `failed ${r.status}`}`
          );
        })
        .catch((e) => console.log(`Warmup Ollama embed model ${ollamaEmbedModel} error: ${e?.message ?? e}`))
    );
  }

  if (llamaCppEnabled) {
    tasks.push(
      fetch(`${llamaCppBaseUrl}/chat/completions`, {
        method: "POST",
        headers: openAiHeaders(llamaCppApiKey || undefined),
        body: JSON.stringify({
          model: llamaCppModel,
          stream: false,
          messages: [{ role: "user", content: "ok" }]
        })
      })
        .then((r) => {
          console.log(`Warmup llama.cpp chat model ${llamaCppModel}: ${r.ok ? "loaded" : `failed ${r.status}`}`);
        })
        .catch((e) => console.log(`Warmup llama.cpp chat model ${llamaCppModel} error: ${e?.message ?? e}`))
    );
  }

  if (llamaCppEmbedModel) {
    tasks.push(
      fetch(`${llamaCppBaseUrl}/embeddings`, {
        method: "POST",
        headers: openAiHeaders(llamaCppApiKey || undefined),
        body: JSON.stringify({
          model: llamaCppEmbedModel,
          input: "ok"
        })
      })
        .then((r) => {
          console.log(
            `Warmup llama.cpp embed model ${llamaCppEmbedModel}: ${r.ok ? "loaded" : `failed ${r.status}`}`
          );
        })
        .catch((e) => console.log(`Warmup llama.cpp embed model ${llamaCppEmbedModel} error: ${e?.message ?? e}`))
    );
  }

  await Promise.allSettled(tasks);
}

app.listen(port, () => {
  console.log(
    `AI gateway listening on :${port} (defaultLocalBackend=${defaultLocalBackend}, keep_alive=${keepAliveRaw})`
  );
  void warmup();
});
