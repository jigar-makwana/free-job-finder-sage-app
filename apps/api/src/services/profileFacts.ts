import { query, withTransaction } from "../db/pool.js";
import { badRequest, notFound } from "../lib/httpError.js";
import { decryptNullable, decryptString, encryptNullable, encryptString } from "../lib/crypto.js";
import { generateId } from "../lib/ids.js";
import {
  isProfileFactActor,
  isProfileFactCategory,
  isProfileFactSourceType,
  isProfileFactStatus,
  type JsonValue,
  type ProfileFactActor,
  type ProfileFactCategory,
  type ProfileFactEventType,
  type ProfileFactSourceType,
  type ProfileFactStatus
} from "../lib/profileFactTypes.js";
import { isSensitiveText } from "../lib/sensitive.js";

export type ProfileFactValue = JsonValue;

export type ProfileFactSourceInput = {
  sourceType: ProfileFactSourceType;
  sourceId?: string;
  sourceLabel?: string;
  evidenceExcerpt?: string;
};

export type CreateProfileFactInput = {
  category: ProfileFactCategory;
  factKey?: string;
  value: ProfileFactValue;
  status?: ProfileFactStatus;
  confidence?: number;
  priority?: number;
  expiresAt?: string | Date | null;
  createdBy?: ProfileFactActor;
  sources?: ProfileFactSourceInput[];
};

export type ProfileFactSource = {
  id: string;
  factId: string;
  sourceType: ProfileFactSourceType;
  sourceId: string | null;
  sourceLabel: string | null;
  evidenceExcerpt: string | null;
  createdAt: Date;
};

export type ProfileFact = {
  id: string;
  category: ProfileFactCategory;
  factKey: string;
  value: ProfileFactValue;
  status: ProfileFactStatus;
  confidence: number | null;
  priority: number;
  createdBy: ProfileFactActor;
  expiresAt: Date | null;
  supersededBy: string | null;
  createdAt: Date;
  updatedAt: Date;
  sources: ProfileFactSource[];
};

type ProfileFactRow = {
  id: string;
  category: ProfileFactCategory;
  fact_key: string;
  value_payload: string;
  status: ProfileFactStatus;
  confidence: number | null;
  priority: number;
  created_by: ProfileFactActor;
  expires_at: Date | null;
  superseded_by: string | null;
  created_at: Date;
  updated_at: Date;
};

type ProfileFactSourceRow = {
  id: string;
  fact_id: string;
  source_type: ProfileFactSourceType;
  source_id: string | null;
  source_label: string | null;
  evidence_excerpt: string | null;
  created_at: Date;
};

type ValidatedCreateProfileFactInput = {
  category: ProfileFactCategory;
  factKey: string;
  value: ProfileFactValue;
  status: ProfileFactStatus;
  confidence: number | null;
  priority: number;
  expiresAt?: string | Date | null;
  createdBy: ProfileFactActor;
  sources: ProfileFactSourceInput[];
};

const STATUS_RANK: Record<ProfileFactStatus, number> = {
  active: 500,
  draft: 300,
  expired: 100,
  rejected: 0,
  superseded: 0
};

const ACTOR_RANK: Record<ProfileFactActor, number> = {
  user: 300,
  system: 200,
  ai: 100
};

const SOURCE_RANK: Record<ProfileFactSourceType, number> = {
  manual: 300,
  role_profile: 240,
  resume_base: 220,
  semantic_memory: 160,
  chat_memory: 140,
  job_feedback: 80
};

export function normalizeFactKey(category: ProfileFactCategory, factKey?: string): string {
  const raw = (factKey || category).trim().toLowerCase();
  const normalized = raw
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80);
  return normalized || category;
}

export function assertProfileFactSafe(
  value: ProfileFactValue,
  sources: ProfileFactSourceInput[] = []
): void {
  const searchable = [
    JSON.stringify(value),
    ...sources.flatMap((source) => [source.sourceLabel ?? "", source.evidenceExcerpt ?? ""])
  ].join("\n");
  if (isSensitiveText(searchable)) {
    throw badRequest("Profile fact contains sensitive content and cannot be stored");
  }
}

export function profileFactPrecedenceScore(fact: Pick<ProfileFact, "status" | "createdBy" | "confidence" | "priority" | "sources">): number {
  const sourceRank = Math.max(0, ...fact.sources.map((source) => SOURCE_RANK[source.sourceType] ?? 0));
  const confidence = Math.round((fact.confidence ?? 0) * 100);
  return STATUS_RANK[fact.status] + ACTOR_RANK[fact.createdBy] + sourceRank + confidence + fact.priority;
}

export function compareProfileFactPrecedence(
  left: Pick<ProfileFact, "status" | "createdBy" | "confidence" | "priority" | "sources" | "updatedAt">,
  right: Pick<ProfileFact, "status" | "createdBy" | "confidence" | "priority" | "sources" | "updatedAt">
): number {
  const score = profileFactPrecedenceScore(right) - profileFactPrecedenceScore(left);
  if (score !== 0) return score;
  return right.updatedAt.getTime() - left.updatedAt.getTime();
}

function parseProfileFactValue(row: Pick<ProfileFactRow, "value_payload">): ProfileFactValue {
  const decrypted = decryptString(row.value_payload);
  try {
    return JSON.parse(decrypted) as ProfileFactValue;
  } catch {
    return "";
  }
}

function rowToSource(row: ProfileFactSourceRow): ProfileFactSource {
  return {
    id: row.id,
    factId: row.fact_id,
    sourceType: row.source_type,
    sourceId: row.source_id,
    sourceLabel: row.source_label,
    evidenceExcerpt: decryptNullable(row.evidence_excerpt),
    createdAt: row.created_at
  };
}

function rowToFact(row: ProfileFactRow, sources: ProfileFactSource[] = []): ProfileFact {
  return {
    id: row.id,
    category: row.category,
    factKey: row.fact_key,
    value: parseProfileFactValue(row),
    status: row.status,
    confidence: row.confidence == null ? null : Number(row.confidence),
    priority: Number(row.priority ?? 0),
    createdBy: row.created_by,
    expiresAt: row.expires_at,
    supersededBy: row.superseded_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    sources
  };
}

function validateCreateInput(input: CreateProfileFactInput): ValidatedCreateProfileFactInput {
  if (!isProfileFactCategory(input.category)) {
    throw badRequest("Invalid profile fact category");
  }
  const createdBy = input.createdBy ?? "ai";
  if (!isProfileFactActor(createdBy)) {
    throw badRequest("Invalid profile fact actor");
  }
  const status = input.status ?? (createdBy === "user" ? "active" : "draft");
  if (!isProfileFactStatus(status)) {
    throw badRequest("Invalid profile fact status");
  }
  const sources = input.sources ?? [];
  for (const source of sources) {
    if (!isProfileFactSourceType(source.sourceType)) {
      throw badRequest("Invalid profile fact source type");
    }
  }
  assertProfileFactSafe(input.value, sources);
  return {
    ...input,
    category: input.category,
    value: input.value,
    factKey: normalizeFactKey(input.category, input.factKey),
    status,
    confidence: input.confidence == null ? null : Math.max(0, Math.min(1, input.confidence)),
    priority: Math.trunc(input.priority ?? 0),
    createdBy,
    sources
  };
}

async function insertFactEvent(
  client: { query: (text: string, params?: unknown[]) => Promise<unknown> },
  userId: string,
  factId: string,
  eventType: ProfileFactEventType,
  actor: ProfileFactActor,
  note?: string | null
): Promise<void> {
  await client.query(
    `INSERT INTO profile_fact_events (id, user_id, fact_id, event_type, actor, note)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [generateId("factevt"), userId, factId, eventType, actor, encryptNullable(note)]
  );
}

export async function createProfileFact(userId: string, input: CreateProfileFactInput): Promise<ProfileFact> {
  const values = validateCreateInput(input);
  return withTransaction(async (client) => {
    const result = await client.query<ProfileFactRow>(
      `INSERT INTO profile_facts (
         id, user_id, category, fact_key, value_payload, status, confidence,
         priority, created_by, expires_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING id, category, fact_key, value_payload, status, confidence, priority,
                 created_by, expires_at, superseded_by, created_at, updated_at`,
      [
        generateId("fact"),
        userId,
        values.category,
        values.factKey,
        encryptString(JSON.stringify(values.value)),
        values.status,
        values.confidence,
        values.priority,
        values.createdBy,
        values.expiresAt ?? null
      ]
    );
    const factRow = result.rows[0];
    const sourceRows: ProfileFactSourceRow[] = [];
    for (const source of values.sources) {
      const sourceResult = await client.query<ProfileFactSourceRow>(
        `INSERT INTO profile_fact_sources (
           id, user_id, fact_id, source_type, source_id, source_label, evidence_excerpt
         ) VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id, fact_id, source_type, source_id, source_label, evidence_excerpt, created_at`,
        [
          generateId("factsrc"),
          userId,
          factRow.id,
          source.sourceType,
          source.sourceId ?? null,
          source.sourceLabel ?? null,
          encryptNullable(source.evidenceExcerpt)
        ]
      );
      sourceRows.push(sourceResult.rows[0]);
    }
    await insertFactEvent(client, userId, factRow.id, "created", values.createdBy);
    if (values.status === "active") {
      await supersedePriorActiveFacts(
        client,
        userId,
        values.category,
        values.factKey,
        factRow.id,
        values.createdBy,
        "superseded by newer fact"
      );
    }
    return rowToFact(factRow, sourceRows.map(rowToSource));
  });
}

/**
 * When a fact becomes the active one for a (category, fact_key), retire any other
 * active fact with the same key: mark it `superseded` and link `superseded_by` to
 * the winner. Keeps exactly one active fact per key (the source of duplicate
 * actives) and records the audit event.
 */
async function supersedePriorActiveFacts(
  client: { query: <T = unknown>(text: string, params?: unknown[]) => Promise<{ rows: T[] }> },
  userId: string,
  category: ProfileFactCategory,
  factKey: string,
  keepFactId: string,
  actor: ProfileFactActor,
  note: string
): Promise<void> {
  const result = await client.query<{ id: string }>(
    `UPDATE profile_facts
        SET status = 'superseded', superseded_by = $4, updated_at = NOW()
      WHERE user_id = $1 AND category = $2 AND fact_key = $3
        AND status = 'active' AND id <> $4
      RETURNING id`,
    [userId, category, factKey, keepFactId]
  );
  for (const row of result.rows) {
    await insertFactEvent(client, userId, row.id, "superseded", actor, note);
  }
}

export async function listProfileFacts(
  userId: string,
  options: { status?: ProfileFactStatus; category?: ProfileFactCategory; limit?: number } = {}
): Promise<ProfileFact[]> {
  const params: unknown[] = [userId];
  const filters = ["user_id = $1"];
  if (options.status) {
    params.push(options.status);
    filters.push(`status = $${params.length}`);
  }
  if (options.category) {
    params.push(options.category);
    filters.push(`category = $${params.length}`);
  }
  params.push(Math.min(Math.max(options.limit ?? 200, 1), 500));

  const result = await query<ProfileFactRow>(
    `SELECT id, category, fact_key, value_payload, status, confidence, priority,
            created_by, expires_at, superseded_by, created_at, updated_at
       FROM profile_facts
      WHERE ${filters.join(" AND ")}
      ORDER BY updated_at DESC
      LIMIT $${params.length}`,
    params
  );
  if (result.rows.length === 0) return [];

  const sourceResult = await query<ProfileFactSourceRow>(
    `SELECT id, fact_id, source_type, source_id, source_label, evidence_excerpt, created_at
       FROM profile_fact_sources
      WHERE user_id = $1 AND fact_id = ANY($2::text[])
      ORDER BY created_at ASC`,
    [userId, result.rows.map((row) => row.id)]
  );
  const sourcesByFact = new Map<string, ProfileFactSource[]>();
  for (const row of sourceResult.rows) {
    const sources = sourcesByFact.get(row.fact_id) ?? [];
    sources.push(rowToSource(row));
    sourcesByFact.set(row.fact_id, sources);
  }
  return result.rows.map((row) => rowToFact(row, sourcesByFact.get(row.id) ?? []));
}

/**
 * Idempotently project a structured **active** fact (e.g. from a role profile).
 * Never overrides an explicit user-authored fact, and no-ops when an identical
 * value already exists for the key — so repeated projection doesn't churn rows.
 * Returns the created fact, or null when skipped.
 */
export async function upsertActiveFact(
  userId: string,
  input: CreateProfileFactInput
): Promise<ProfileFact | null> {
  const factKey = normalizeFactKey(input.category, input.factKey);
  const sameKey = (await listProfileFacts(userId, { status: "active", category: input.category })).filter(
    (fact) => fact.factKey === factKey
  );
  if (sameKey.some((fact) => fact.createdBy === "user")) return null; // respect explicit user facts
  const incoming = JSON.stringify(input.value);
  if (sameKey.some((fact) => JSON.stringify(fact.value) === incoming)) return null; // unchanged
  return createProfileFact(userId, { ...input, factKey, status: "active" });
}

/**
 * Propose an AI-extracted **draft** fact (e.g. from a resume). Skips when the key
 * is already known in any meaningful state (active/draft/rejected) so we never
 * duplicate a proposal or re-nag a fact the user already rejected.
 */
export async function proposeDraftFact(
  userId: string,
  input: CreateProfileFactInput
): Promise<ProfileFact | null> {
  const factKey = normalizeFactKey(input.category, input.factKey);
  const known = (await listProfileFacts(userId, { category: input.category })).some(
    (fact) =>
      fact.factKey === factKey &&
      (fact.status === "active" || fact.status === "draft" || fact.status === "rejected")
  );
  if (known) return null;
  return createProfileFact(userId, { ...input, factKey, status: "draft", createdBy: "ai" });
}

export async function updateProfileFactStatus(
  userId: string,
  factId: string,
  status: ProfileFactStatus,
  actor: ProfileFactActor = "user",
  note?: string | null
): Promise<ProfileFact> {
  if (!isProfileFactStatus(status)) {
    throw badRequest("Invalid profile fact status");
  }
  if (!isProfileFactActor(actor)) {
    throw badRequest("Invalid profile fact actor");
  }
  const eventType: ProfileFactEventType =
    status === "active"
      ? "activated"
      : status === "rejected"
        ? "rejected"
        : status === "expired"
          ? "expired"
          : status === "superseded"
            ? "superseded"
            : "edited";

  return withTransaction(async (client) => {
    const result = await client.query<ProfileFactRow>(
      `UPDATE profile_facts
          SET status = $3, updated_at = NOW()
        WHERE user_id = $1 AND id = $2
        RETURNING id, category, fact_key, value_payload, status, confidence, priority,
                  created_by, expires_at, superseded_by, created_at, updated_at`,
      [userId, factId, status]
    );
    const row = result.rows[0];
    if (!row) throw notFound("Profile fact not found");
    await insertFactEvent(client, userId, factId, eventType, actor, note);
    if (status === "active") {
      await supersedePriorActiveFacts(
        client,
        userId,
        row.category,
        row.fact_key,
        factId,
        actor,
        "superseded by reactivated fact"
      );
    }
    const sources = await client.query<ProfileFactSourceRow>(
      `SELECT id, fact_id, source_type, source_id, source_label, evidence_excerpt, created_at
         FROM profile_fact_sources
        WHERE user_id = $1 AND fact_id = $2
        ORDER BY created_at ASC`,
      [userId, factId]
    );
    return rowToFact(row, sources.rows.map(rowToSource));
  });
}
