import { query } from "../db/pool.js";
import { decryptString, encryptString } from "../lib/crypto.js";
import { generateId } from "../lib/ids.js";
import type { ProfileFactCategory, ProfileFactStatus } from "../lib/profileFactTypes.js";
import { compareProfileFactPrecedence, listProfileFacts, type ProfileFact as StoredProfileFact } from "./profileFacts.js";

type CategoryView = {
  title: string;
  emptyText: string;
};

const CATEGORY_VIEWS: Record<ProfileFactCategory, CategoryView> = {
  role_target: { title: "Role Targets", emptyText: "No role targets yet." },
  skill: { title: "Skills", emptyText: "No skills yet." },
  industry: { title: "Industries", emptyText: "No industries yet." },
  location_preference: { title: "Location", emptyText: "No location preferences yet." },
  work_preference: { title: "Work Preferences", emptyText: "No work preferences yet." },
  strength: { title: "Strengths", emptyText: "No strengths yet." },
  constraint: { title: "Constraints", emptyText: "No constraints yet." },
  deal_breaker: { title: "Deal Breakers", emptyText: "No deal breakers yet." },
  resume_evidence: { title: "Resume Evidence", emptyText: "No resume evidence yet." },
  job_search_preference: { title: "Job Search Preferences", emptyText: "No job search preferences yet." }
};

export type UserProfileFactView = {
  id: string;
  key: string;
  text: string;
  status: ProfileFactStatus;
  confirmed: boolean;
  /** True when this active fact conflicts with another active fact in a
   * single-intent category (e.g. two role targets) and should be reviewed. */
  needsReview: boolean;
  confidence: number | null;
  sourceCount: number;
  sourceTypes: string[];
  updatedAt: Date;
};

// Categories where 2+ active facts usually means a contradiction to resolve.
const SINGLE_INTENT_CATEGORIES = new Set<ProfileFactCategory>(["role_target"]);

export type UserProfileSection = {
  category: ProfileFactCategory;
  title: string;
  facts: UserProfileFactView[];
};

export type UserProfileProjection = {
  summary: string;
  sections: UserProfileSection[];
  counts: Record<ProfileFactStatus | "total" | "confirmed" | "inferred" | "needsReview", number>;
  lastUpdatedAt: Date | null;
};

const SECTION_ORDER = Object.keys(CATEGORY_VIEWS) as ProfileFactCategory[];
const visibleStatuses = new Set<ProfileFactStatus>(["active", "draft"]);

function valueToText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    return value.map(valueToText).filter(Boolean).join(", ");
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.label === "string") return record.label.trim();
    if (typeof record.value === "string") return record.value.trim();
    if (typeof record.name === "string") return record.name.trim();
    return Object.entries(record)
      .map(([key, entry]) => `${key}: ${valueToText(entry)}`)
      .filter((entry) => !entry.endsWith(": "))
      .join(", ");
  }
  return "";
}

function factToView(fact: StoredProfileFact): UserProfileFactView {
  const sourceTypes = Array.from(new Set(fact.sources.map((source) => source.sourceType)));
  return {
    id: fact.id,
    key: fact.factKey,
    text: valueToText(fact.value) || fact.factKey,
    status: fact.status,
    confirmed: fact.status === "active" && fact.createdBy === "user",
    needsReview: false,
    confidence: fact.confidence,
    sourceCount: fact.sources.length,
    sourceTypes,
    updatedAt: fact.updatedAt
  };
}

/** A fact past its `expires_at` is treated as expired regardless of stored status. */
function isFactExpired(fact: StoredProfileFact, now: number): boolean {
  return fact.expiresAt != null && fact.expiresAt.getTime() <= now;
}

function countFacts(facts: StoredProfileFact[], now: number): UserProfileProjection["counts"] {
  const counts = {
    total: facts.length,
    active: 0,
    draft: 0,
    rejected: 0,
    superseded: 0,
    expired: 0,
    confirmed: 0,
    inferred: 0,
    needsReview: 0
  };
  for (const fact of facts) {
    const status = isFactExpired(fact, now) ? "expired" : fact.status;
    counts[status] += 1;
    if (status === "active" && fact.createdBy === "user") {
      counts.confirmed += 1;
    } else if (status === "draft" || (status === "active" && fact.createdBy !== "user")) {
      counts.inferred += 1;
    }
  }
  return counts;
}

function buildSummary(sections: UserProfileSection[]): string {
  const phrases = sections
    .map((section) => {
      const texts = section.facts
        .filter((fact) => fact.status === "active")
        .slice(0, 4)
        .map((fact) => fact.text);
      return texts.length > 0 ? `${section.title}: ${texts.join(", ")}` : "";
    })
    .filter(Boolean)
    .slice(0, 6);
  return phrases.length > 0 ? phrases.join("\n") : "No active profile facts yet.";
}

export function buildUserProfileFromFacts(facts: StoredProfileFact[]): UserProfileProjection {
  const now = Date.now();
  const sortedFacts = [...facts].sort(compareProfileFactPrecedence);
  // Collapse duplicates: keep only the highest-precedence visible fact per
  // (category, key). `sortedFacts` is precedence-ordered, so first wins.
  const seenKeys = new Set<string>();
  const sections = SECTION_ORDER.map((category) => ({
    category,
    title: CATEGORY_VIEWS[category].title,
    facts: sortedFacts
      .filter(
        (fact) =>
          fact.category === category &&
          visibleStatuses.has(fact.status) &&
          !isFactExpired(fact, now)
      )
      .filter((fact) => {
        const key = `${fact.category}::${fact.factKey}`;
        if (seenKeys.has(key)) return false;
        seenKeys.add(key);
        return true;
      })
      .map(factToView)
  })).filter((section) => section.facts.length > 0);

  // Conflict surfacing: in a single-intent category, 2+ active facts is a likely
  // contradiction — flag them so the user can reject the stale one.
  const counts = countFacts(facts, now);
  for (const section of sections) {
    if (!SINGLE_INTENT_CATEGORIES.has(section.category)) continue;
    const activeFacts = section.facts.filter((fact) => fact.status === "active");
    if (activeFacts.length < 2) continue;
    for (const fact of activeFacts) {
      fact.needsReview = true;
      counts.needsReview += 1;
    }
  }

  const lastUpdatedAt = facts.reduce<Date | null>(
    (latest, fact) => (!latest || fact.updatedAt > latest ? fact.updatedAt : latest),
    null
  );

  return {
    summary: buildSummary(sections),
    sections,
    counts,
    lastUpdatedAt
  };
}

/**
 * Cheap invalidation token for a user's facts: row count + latest mutation +
 * the next future expiry. Any add/edit/reject/restore bumps count/updated_at,
 * and a fact crossing its `expires_at` changes the min-future-expiry — so a
 * stale cached snapshot is detected without decrypting every fact row.
 */
async function currentFactsVersion(userId: string): Promise<string> {
  const result = await query<{ n: number; maxu: string; nextexp: string }>(
    `SELECT COUNT(*)::int AS n,
            COALESCE(MAX(EXTRACT(EPOCH FROM updated_at) * 1000), 0)::bigint AS maxu,
            COALESCE(MIN(EXTRACT(EPOCH FROM expires_at) * 1000) FILTER (WHERE expires_at > NOW()), 0)::bigint AS nextexp
       FROM profile_facts
      WHERE user_id = $1`,
    [userId]
  );
  const row = result.rows[0];
  return `${row?.n ?? 0}:${row?.maxu ?? 0}:${row?.nextexp ?? 0}`;
}

/** JSON round-trips Dates to strings; restore the ones the contract exposes. */
function reviveProjection(raw: UserProfileProjection): UserProfileProjection {
  return {
    ...raw,
    lastUpdatedAt: raw.lastUpdatedAt ? new Date(raw.lastUpdatedAt) : null,
    sections: raw.sections.map((section) => ({
      ...section,
      facts: section.facts.map((fact) => ({ ...fact, updatedAt: new Date(fact.updatedAt) }))
    }))
  };
}

/**
 * Readable profile projection with an encrypted DB snapshot cache. On a cache
 * hit (facts unchanged) this skips the full fact scan + decrypt — important
 * because the projection now feeds every chat turn, smart-search cycle, and
 * resume generation via the unified-memory builder. Cache read/write failures
 * fall back to a fresh computation.
 */
export async function getUserProfileProjection(userId: string): Promise<UserProfileProjection> {
  const version = await currentFactsVersion(userId);

  try {
    const cached = await query<{ summary_payload: string; source_hash: string | null }>(
      "SELECT summary_payload, source_hash FROM profile_snapshots WHERE user_id = $1 LIMIT 1",
      [userId]
    );
    const row = cached.rows[0];
    if (row && row.source_hash === version) {
      return reviveProjection(JSON.parse(decryptString(row.summary_payload)) as UserProfileProjection);
    }
  } catch (error) {
    console.warn("Profile snapshot read skipped:", error instanceof Error ? error.message : error);
  }

  const facts = await listProfileFacts(userId, { limit: 500 });
  const projection = buildUserProfileFromFacts(facts);

  try {
    await query(
      `INSERT INTO profile_snapshots (id, user_id, summary_payload, source_hash, updated_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (user_id) DO UPDATE
         SET summary_payload = EXCLUDED.summary_payload,
             source_hash = EXCLUDED.source_hash,
             updated_at = NOW()`,
      [generateId("psnap"), userId, encryptString(JSON.stringify(projection)), version]
    );
  } catch (error) {
    console.warn("Profile snapshot write skipped:", error instanceof Error ? error.message : error);
  }

  return projection;
}
