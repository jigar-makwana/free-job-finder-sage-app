import { query } from "../db/pool.js";
import { generateId } from "../lib/ids.js";
import type { SourceType } from "../types.js";

export type UpsertSource = {
  url: string;
  sourceType: SourceType;
  label?: string;
  actorId: string;
};

/** Insert or update a single source for a user. */
export async function upsertSource(userId: string, source: UpsertSource): Promise<void> {
  await query(
    `INSERT INTO job_sources (id, user_id, url, source_type, label, added_by, updated_by)
     VALUES ($1, $2, $3, $4, $5, $6, $6)
     ON CONFLICT (user_id, url)
     DO UPDATE SET source_type = EXCLUDED.source_type, label = EXCLUDED.label,
                   updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [generateId("source"), userId, source.url, source.sourceType, source.label ?? "", source.actorId]
  );
}

export async function upsertSources(userId: string, sources: UpsertSource[]): Promise<void> {
  for (const source of sources) {
    await upsertSource(userId, source);
  }
}

export async function listSources(userId: string) {
  const result = await query(
    `SELECT id, url, source_type, label, enabled, created_at, updated_at, added_by, updated_by
     FROM job_sources
     WHERE user_id = $1
     ORDER BY updated_at DESC
     LIMIT 500`,
    [userId]
  );
  return result.rows.map((row) => ({
    id: row.id,
    url: row.url,
    sourceType: row.source_type,
    label: row.label,
    enabled: row.enabled,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    addedBy: row.added_by,
    updatedBy: row.updated_by
  }));
}

export async function getSourceById(userId: string, id: string) {
  const result = await query<{ id: string; url: string; source_type: string; enabled: boolean }>(
    "SELECT id, url, source_type, enabled FROM job_sources WHERE user_id = $1 AND id = $2 LIMIT 1",
    [userId, id]
  );
  return result.rowCount === 0 ? null : result.rows[0];
}

export type SourcePatch = { label?: string; sourceType?: SourceType; enabled?: boolean };

export async function updateSource(
  userId: string,
  id: string,
  patch: SourcePatch
): Promise<boolean> {
  const sets: string[] = [];
  const params: unknown[] = [];
  const push = (column: string, value: unknown) => {
    params.push(value);
    sets.push(`${column} = $${params.length}`);
  };
  if (patch.label !== undefined) push("label", patch.label.trim());
  if (patch.sourceType !== undefined) push("source_type", patch.sourceType);
  if (patch.enabled !== undefined) push("enabled", patch.enabled);
  if (sets.length === 0) return false;
  sets.push("updated_at = NOW()");

  params.push(userId, id);
  const result = await query(
    `UPDATE job_sources SET ${sets.join(", ")}
     WHERE user_id = $${params.length - 1} AND id = $${params.length}`,
    params
  );
  return (result.rowCount ?? 0) > 0;
}

export async function deleteSource(userId: string, id: string): Promise<boolean> {
  const result = await query("DELETE FROM job_sources WHERE user_id = $1 AND id = $2", [userId, id]);
  return (result.rowCount ?? 0) > 0;
}

/** Return source URLs for a user, optionally restricted to a URL allowlist. */
export async function sourceUrlsForUser(
  userId: string,
  limit: number,
  restrictTo?: string[]
): Promise<string[]> {
  const params: unknown[] = [userId];
  let where = "user_id = $1 AND enabled = TRUE";
  if (restrictTo && restrictTo.length > 0) {
    params.push(restrictTo);
    where += ` AND url = ANY($${params.length}::text[])`;
  }
  params.push(limit);
  const result = await query<{ url: string }>(
    `SELECT url FROM job_sources WHERE ${where} ORDER BY updated_at DESC LIMIT $${params.length}`,
    params
  );
  return Array.from(new Set(result.rows.map((r) => r.url)));
}
