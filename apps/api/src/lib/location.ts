/**
 * Decide whether a job's location should show in Matched Jobs given the
 * "US or Remote only" rule. Deliberately conservative: a blank/unknown or
 * ambiguous location is KEPT (we only drop locations that clearly name a
 * non-US country) so we don't over-exclude jobs that simply omit a country.
 */

export const US_STATE_NAMES = [
  "alabama", "alaska", "arizona", "arkansas", "california", "colorado", "connecticut",
  "delaware", "florida", "georgia", "hawaii", "idaho", "illinois", "indiana", "iowa",
  "kansas", "kentucky", "louisiana", "maine", "maryland", "massachusetts", "michigan",
  "minnesota", "mississippi", "missouri", "montana", "nebraska", "nevada",
  "new hampshire", "new jersey", "new mexico", "new york", "north carolina",
  "north dakota", "ohio", "oklahoma", "oregon", "pennsylvania", "rhode island",
  "south carolina", "south dakota", "tennessee", "texas", "utah", "vermont",
  "virginia", "washington", "west virginia", "wisconsin", "wyoming",
  "district of columbia", "puerto rico"
] as const;

const US_STATE_NAME_SET = new Set<string>(US_STATE_NAMES);

// 2-letter codes are only trusted in a "City, ST" position (after a comma) to
// avoid matching common words like "in", "or", "me", "hi".
const US_STATE_ABBR = [
  "al", "ak", "az", "ar", "ca", "co", "ct", "de", "fl", "ga", "hi", "id", "il", "in",
  "ia", "ks", "ky", "la", "me", "md", "ma", "mi", "mn", "ms", "mo", "mt", "ne", "nv",
  "nh", "nj", "nm", "ny", "nc", "nd", "oh", "ok", "or", "pa", "ri", "sc", "sd", "tn",
  "tx", "ut", "vt", "va", "wa", "wv", "wi", "wy", "dc", "pr"
];

const NON_US_COUNTRIES = [
  "united kingdom", "uk", "england", "scotland", "wales", "northern ireland",
  "ireland", "canada", "india", "germany", "france", "spain", "portugal", "italy",
  "netherlands", "belgium", "switzerland", "austria", "luxembourg", "sweden",
  "norway", "denmark", "finland", "iceland", "poland", "czech", "slovakia",
  "romania", "bulgaria", "hungary", "greece", "croatia", "serbia", "ukraine",
  "russia", "turkey", "israel", "united arab emirates", "uae", "saudi arabia",
  "qatar", "kuwait", "bahrain", "australia", "new zealand", "singapore",
  "malaysia", "indonesia", "philippines", "thailand", "vietnam", "japan",
  "china", "hong kong", "taiwan", "south korea", "brazil", "argentina", "chile",
  "colombia", "peru", "uruguay", "mexico", "egypt", "morocco", "south africa",
  "nigeria", "kenya", "ghana", "pakistan", "bangladesh", "sri lanka", "nepal"
];

const word = (s: string) => new RegExp(`\\b${s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);

export function normalizeUsStateName(name?: string | null): string {
  const normalized = String(name || "").trim().toLowerCase().replace(/\s+/g, " ");
  return US_STATE_NAME_SET.has(normalized) ? normalized : "";
}

export function formatUsStateName(name?: string | null): string {
  const normalized = normalizeUsStateName(name);
  if (!normalized) return "";
  return normalized.replace(/\b\w/g, (letter) => letter.toUpperCase());
}

export function isUsOrRemoteLocation(location?: string | null): boolean {
  const raw = (location || "").trim();
  if (!raw) return true; // unknown — keep
  const lower = raw.toLowerCase();

  // Remote / work-from-home anywhere.
  if (/\b(remote|anywhere|work from home|wfh|distributed)\b/.test(lower)) return true;
  // Explicit United States markers.
  if (/\bunited states\b/.test(lower)) return true;
  if (/\bu\.?s\.?a\.?\b/.test(lower)) return true;
  if (/\bu\.?s\.?\b/.test(lower)) return true;
  if (/\bamerica\b/.test(lower)) return true;

  // Full US state names, or a "City, ST" abbreviation.
  if (US_STATE_NAMES.some((s) => word(s).test(lower))) return true;
  if (US_STATE_ABBR.some((a) => new RegExp(`,\\s*${a}\\b`).test(lower))) return true;

  // A clearly non-US country is named — exclude.
  if (NON_US_COUNTRIES.some((c) => word(c).test(lower))) return false;

  // Has a location but no clear US/non-US signal (e.g. a bare city) — keep.
  return true;
}
