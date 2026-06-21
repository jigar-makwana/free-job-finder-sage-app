import { lookup } from "node:dns/promises";
import net from "node:net";
import { config } from "../config.js";

/**
 * Fetch a user-supplied URL with optional SSRF protection and a timeout.
 *
 * When `config.blockPrivateNetworkFetches` is enabled, the target hostname is
 * resolved and requests to loopback, private, link-local, or otherwise
 * non-public addresses are rejected before the socket is opened. This is the
 * guard that keeps the crawler / role-finder from reaching internal cluster
 * services or cloud metadata endpoints.
 */
export async function safeFetch(
  url: string,
  init: RequestInit = {},
  timeoutMs = 12_000
): Promise<Response> {
  const parsed = new URL(url);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Blocked non-http(s) URL: ${parsed.protocol}`);
  }

  if (config.blockPrivateNetworkFetches) {
    await assertPublicHost(parsed.hostname);
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal, redirect: "manual" });
  } finally {
    clearTimeout(timeout);
  }
}

async function assertPublicHost(hostname: string): Promise<void> {
  const literal = net.isIP(hostname) ? hostname : null;
  const addresses = literal
    ? [literal]
    : (await lookup(hostname, { all: true })).map((entry) => entry.address);

  for (const address of addresses) {
    if (isPrivateAddress(address)) {
      throw new Error(`Blocked request to private address (${address}) for host ${hostname}`);
    }
  }
}

function isPrivateAddress(address: string): boolean {
  if (net.isIPv4(address)) {
    const [a, b] = address.split(".").map(Number);
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 127) return true; // loopback
    if (a === 0) return true; // "this" network
    if (a === 169 && b === 254) return true; // link-local / metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
    return false;
  }

  const lower = address.toLowerCase();
  if (lower === "::1" || lower === "::") return true; // loopback / unspecified
  if (lower.startsWith("fe80")) return true; // link-local
  if (lower.startsWith("fc") || lower.startsWith("fd")) return true; // unique local
  if (lower.startsWith("::ffff:")) return isPrivateAddress(lower.slice(7)); // IPv4-mapped
  return false;
}
