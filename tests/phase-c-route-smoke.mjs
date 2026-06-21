#!/usr/bin/env node

const baseUrl = process.env.SMOKE_BASE_URL || "http://127.0.0.1:4000";
const expectCloud = process.env.SMOKE_EXPECT_CLOUD === "true";
const passcode = process.env.SMOKE_PASSCODE || "route-smoke-pass";
const displayName = `route-smoke-${Date.now()}`;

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

async function chat(token, message) {
  const result = await request("/api/ai/chat", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json"
    },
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

function assertRoute(label, result, expectedRoute, expectedReason) {
  const ok =
    result.route === expectedRoute &&
    (!expectedReason || result.reason === expectedReason) &&
    typeof result.memoryUsed === "boolean" &&
    typeof result.memoryCount === "number" &&
    typeof result.savedMemoryCount === "number" &&
    String(result.reply || "").length > 0;

  console.log(
    `${ok ? "PASS" : "FAIL"} ${label}: route=${result.route} reason=${result.reason} memoryUsed=${result.memoryUsed} memoryCount=${result.memoryCount} savedMemoryCount=${result.savedMemoryCount}`
  );

  if (!ok) {
    throw new Error(
      `${label} expected route=${expectedRoute}${expectedReason ? ` reason=${expectedReason}` : ""}`
    );
  }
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

  const defaultResult = await chat(signup.token, "Reply with one short sentence for a route smoke test.");
  assertRoute("default-local", defaultResult, "local");

  const sensitiveResult = await chat(
    signup.token,
    "This mentions a password, so confirm sensitive routing in one short sentence."
  );
  assertRoute("sensitive-local", sensitiveResult, "local", "sensitive_content_stays_local");

  if (expectCloud) {
    const cloudResult = await chat(signup.token, "[cloud] Reply with one short sentence for a cloud route smoke test.");
    assertRoute("explicit-cloud", cloudResult, "cloud", "explicit_deep_reasoning");
  } else {
    console.log("SKIP explicit-cloud: SMOKE_EXPECT_CLOUD=false");
  }

  console.log(
    JSON.stringify(
      {
        status: "ok",
        baseUrl,
        displayName,
        cloudExpected: expectCloud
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
