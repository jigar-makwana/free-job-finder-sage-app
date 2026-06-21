#!/usr/bin/env node

const baseUrl = process.env.SMOKE_BASE_URL || "http://127.0.0.1:4000";
const passcode = process.env.SMOKE_PASSCODE || "memory-smoke-pass";
const displayName = `memory-smoke-${Date.now()}`;
const marker = `memory-marker-${Date.now()}`;

async function request(path, options = {}) {
  const response = await fetch(`${baseUrl}${path}`, options);
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }

  if (!response.ok) {
    throw new Error(`${path} failed: ${response.status} ${text}`);
  }

  return body;
}

async function authorized(token, path, options = {}) {
  return request(path, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(options.headers || {})
    }
  });
}

async function chat(token, message) {
  const result = await authorized(token, "/api/ai/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      message,
      scope: "conversation",
      includeRecentOpportunities: false
    })
  });

  for (const key of ["reply", "route", "reason", "memoryUsed", "memoryCount", "savedMemoryCount"]) {
    if (!(key in result)) {
      throw new Error(`Chat response missing ${key}: ${JSON.stringify(result)}`);
    }
  }

  return result;
}

async function main() {
  const health = await request("/health");
  if (health?.status !== "ok") {
    throw new Error(`Health check failed: ${JSON.stringify(health)}`);
  }

  const signup = await request("/api/auth/signup", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ displayName, passcode })
  });

  if (!signup?.token) {
    throw new Error(`Signup did not return token: ${JSON.stringify(signup)}`);
  }

  const memoryContent =
    `For ${marker}, the user prefers direct bullet-point prep and is targeting platform engineering roles.`;

  const saved = await authorized(signup.token, "/api/ai/memory/items", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      type: "semantic",
      content: memoryContent,
      source: "phase-b-smoke",
      confidence: 0.95,
      metadata: { marker }
    })
  }).catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("Semantic memory is disabled or no embedding model is configured")) {
      console.log("SKIP memory-smoke: semantic memory is disabled in this environment");
      process.exit(0);
    }
    throw error;
  });

  if (!saved?.id) {
    throw new Error(`Memory save did not return an id: ${JSON.stringify(saved)}`);
  }

  const search = await authorized(signup.token, "/api/ai/memory/search", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      query: `${marker} platform engineering bullet-point prep`,
      topK: 5
    })
  });

  if (!Array.isArray(search) || !search.some((item) => item.id === saved.id)) {
    throw new Error(`Saved memory was not found by semantic search: ${JSON.stringify(search)}`);
  }

  const result = await chat(
    signup.token,
    `Using what you remember about ${marker}, give one short prep suggestion.`
  );

  const ok = result.memoryUsed === true && result.memoryCount > 0 && String(result.reply || "").length > 0;
  console.log(
    `${ok ? "PASS" : "FAIL"} memory-chat: route=${result.route} reason=${result.reason} memoryUsed=${result.memoryUsed} memoryCount=${result.memoryCount} savedMemoryCount=${result.savedMemoryCount}`
  );

  if (!ok) {
    throw new Error(`Expected memoryUsed=true and memoryCount>0: ${JSON.stringify(result)}`);
  }

  const recent = await authorized(signup.token, "/api/ai/memory/recent");
  if (!Array.isArray(recent) || !recent.some((item) => item.id === saved.id)) {
    throw new Error(`Recent memory list did not include saved item: ${JSON.stringify(recent)}`);
  }

  console.log(
    JSON.stringify(
      {
        status: "ok",
        baseUrl,
        displayName,
        marker,
        memoryId: saved.id
      },
      null,
      2
    )
  );
}

main().catch((error) => {
  console.error(`SMOKE FAILED: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
