/**
 * Catalog of cloud AI providers the Connections tab can offer.
 *
 * All listed providers speak the OpenAI-compatible Chat Completions protocol
 * (`POST {baseUrl}/chat/completions` with `Authorization: Bearer <key>`), which
 * the ai-gateway already implements. Adding another such provider is just a new
 * entry here. `custom` is limited to public HTTPS OpenAI-compatible endpoints.
 */

export type AiProvider = "openai" | "anthropic" | "gemini" | "openrouter" | "custom";

export type ProviderPreset = {
  provider: AiProvider;
  label: string;
  /** Fixed base URL for presets; empty for `custom` (user supplies it). */
  baseUrl: string;
  /** Whether the user must provide their own base URL (custom only). */
  requiresBaseUrl: boolean;
  docsUrl: string;
  modelPlaceholder: string;
};

export const PROVIDER_PRESETS: Record<AiProvider, ProviderPreset> = {
  openai: {
    provider: "openai",
    label: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    requiresBaseUrl: false,
    docsUrl: "https://platform.openai.com/api-keys",
    modelPlaceholder: "gpt-4o-mini"
  },
  anthropic: {
    provider: "anthropic",
    label: "Anthropic (Claude)",
    baseUrl: "https://api.anthropic.com/v1",
    requiresBaseUrl: false,
    docsUrl: "https://console.anthropic.com/settings/keys",
    modelPlaceholder: "claude-sonnet-4-6"
  },
  gemini: {
    provider: "gemini",
    label: "Google Gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    requiresBaseUrl: false,
    docsUrl: "https://aistudio.google.com/app/apikey",
    modelPlaceholder: "gemini-2.0-flash"
  },
  openrouter: {
    provider: "openrouter",
    label: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    requiresBaseUrl: false,
    docsUrl: "https://openrouter.ai/keys",
    modelPlaceholder: "openrouter/auto"
  },
  custom: {
    provider: "custom",
    label: "Custom (OpenAI-compatible)",
    baseUrl: "",
    requiresBaseUrl: true,
    docsUrl: "",
    modelPlaceholder: "model-name"
  }
};

/** Ordered catalog for the UI (no secrets; safe to send to the browser). */
export function providerCatalog(): ProviderPreset[] {
  return Object.values(PROVIDER_PRESETS);
}

export function isAiProvider(value: string): value is AiProvider {
  return value in PROVIDER_PRESETS;
}

function isPrivateAddressLiteral(hostname: string): boolean {
  if (hostname === "localhost" || hostname.endsWith(".localhost")) {
    return true;
  }
  if (hostname === "::1" || hostname === "::") return true;
  if (/^fe[89ab]/.test(hostname)) return true;
  if (hostname.startsWith("fc") || hostname.startsWith("fd")) return true;
  if (hostname.startsWith("::ffff:")) return isPrivateAddressLiteral(hostname.slice(7));
  const ipv4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(hostname);
  if (!ipv4) {
    return false;
  }
  const a = Number(ipv4[1]);
  const b = Number(ipv4[2]);
  if (a === 10) return true;
  if (a === 127) return true;
  if (a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

/**
 * Resolve the base URL for a connection. Presets use their fixed URL; `custom`
 * uses the user-supplied URL (trailing slash trimmed). Throws if a custom base
 * URL is missing or clearly targets a non-public endpoint; the ai-gateway also
 * performs DNS-based private-network checks before any per-user cloud fetch.
 */
export function resolveBaseUrl(provider: AiProvider, customBaseUrl?: string): string {
  const preset = PROVIDER_PRESETS[provider];
  if (!preset.requiresBaseUrl) {
    return preset.baseUrl;
  }
  const trimmed = (customBaseUrl ?? "").trim().replace(/\/+$/, "");
  if (!trimmed) {
    throw new Error("A base URL is required for a custom provider");
  }
  const parsed = new URL(trimmed);
  if (parsed.protocol !== "https:") {
    throw new Error("Custom provider base URL must use https");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Custom provider base URL must not include credentials");
  }
  if (isPrivateAddressLiteral(parsed.hostname.toLowerCase().replace(/^\[|\]$/g, ""))) {
    throw new Error("Custom provider base URL must use a public host");
  }
  return trimmed;
}
