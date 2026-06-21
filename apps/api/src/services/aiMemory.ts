import { query } from "../db/pool.js";
import { generateId } from "../lib/ids.js";
import { decryptString, encryptString } from "../lib/crypto.js";
import type { AiRole, AiScope } from "../types.js";

export type AiMemoryEntry = { id: string; role: AiRole; content: string; scope: AiScope; createdAt: Date };

export async function appendAiMemory(
  userId: string,
  scope: AiScope,
  role: AiRole,
  content: string
): Promise<void> {
  await query(
    `INSERT INTO ai_memory (id, user_id, scope, role, content)
     VALUES ($1, $2, $3, $4, $5)`,
    [generateId("mem"), userId, scope, role, encryptString(content)]
  );
}

/** Return the most recent `limit` entries in chronological order. */
export async function listAiMemory(
  userId: string,
  scope: AiScope,
  limit = 20
): Promise<AiMemoryEntry[]> {
  const result = await query<{
    id: string;
    role: AiRole;
    content: string;
    scope: AiScope;
    created_at: Date;
  }>(
    `SELECT id, role, content, scope, created_at
     FROM ai_memory
     WHERE user_id = $1 AND scope = $2
     ORDER BY created_at DESC
     LIMIT $3`,
    [userId, scope, limit]
  );
  return result.rows
    .reverse()
    .map((row) => ({
      id: row.id,
      role: row.role,
      content: decryptString(row.content),
      scope: row.scope,
      createdAt: row.created_at
    }));
}

export async function clearAiMemory(userId: string, scope: AiScope): Promise<number> {
  const result = await query("DELETE FROM ai_memory WHERE user_id = $1 AND scope = $2", [
    userId,
    scope
  ]);
  return result.rowCount ?? 0;
}
