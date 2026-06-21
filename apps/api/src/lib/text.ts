/** Shared, dependency-free text/URL normalization helpers. */

export function safeLower(value: string): string {
  return value.trim().toLowerCase();
}

export function normalizeUrl(raw?: string): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (trimmed.includes(".")) return `https://${trimmed}`;
  return trimmed;
}

export function normalizeDateInput(raw?: string): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  return trimmed || null;
}

/** Normalize a URL for use as a stable source key (strips the fragment). */
export function normalizeSourceUrl(raw: string): string {
  const normalized = normalizeUrl(raw);
  if (!normalized) return "";
  try {
    const parsed = new URL(normalized);
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return normalized;
  }
}

export function parseUrlsFromText(text: string): string[] {
  const matches = text.match(/https?:\/\/[^\s)]+/gi) ?? [];
  return Array.from(new Set(matches.map((item) => item.trim())));
}
