import type { PoolClient } from "pg";
import { query, withTransaction } from "../db/pool.js";
import { generateId } from "../lib/ids.js";
import { decryptString, encryptString } from "../lib/crypto.js";
import { resolveBaseUrl, type AiProvider } from "../lib/aiProviders.js";
import { badRequest } from "../lib/httpError.js";

/** A connection as exposed to the client: never includes the API key. */
export type PublicConnection = {
  id: string;
  provider: AiProvider;
  label: string | null;
  baseUrl: string;
  model: string;
  keyLast4: string;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
};

/** A resolved connection for server-side use: includes the decrypted key. */
export type ResolvedCloudConnection = {
  id: string;
  baseUrl: string;
  apiKey: string;
  model: string;
};

export type CreateConnectionInput = {
  provider: AiProvider;
  label?: string;
  baseUrl?: string;
  model: string;
  apiKey: string;
  isDefault?: boolean;
};

export type UpdateConnectionInput = {
  label?: string;
  baseUrl?: string;
  model?: string;
  apiKey?: string;
  isDefault?: boolean;
};

type ConnectionRow = {
  id: string;
  provider: string;
  label: string | null;
  base_url: string;
  model: string;
  key_last4: string;
  is_default: boolean;
  created_at: string;
  updated_at: string;
};

function toPublic(row: ConnectionRow): PublicConnection {
  return {
    id: row.id,
    provider: row.provider as AiProvider,
    label: row.label,
    baseUrl: row.base_url,
    model: row.model,
    keyLast4: row.key_last4,
    isDefault: row.is_default,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function lastFour(apiKey: string): string {
  return apiKey.slice(-4).padStart(4, "•");
}

function resolveConnectionBaseUrl(provider: AiProvider, baseUrl?: string): string {
  try {
    return resolveBaseUrl(provider, baseUrl);
  } catch (error) {
    throw badRequest(error instanceof Error ? error.message : "Invalid connection base URL");
  }
}

/** Clear the default flag for every other connection of this user. */
async function clearOtherDefaults(client: PoolClient, userId: string, keepId?: string): Promise<void> {
  await client.query(
    `UPDATE ai_connections SET is_default = FALSE, updated_at = NOW()
     WHERE user_id = $1 AND is_default = TRUE AND ($2::text IS NULL OR id <> $2)`,
    [userId, keepId ?? null]
  );
}

export async function listConnections(userId: string): Promise<PublicConnection[]> {
  const result = await query<ConnectionRow>(
    `SELECT id, provider, label, base_url, model, key_last4, is_default, created_at, updated_at
     FROM ai_connections
     WHERE user_id = $1
     ORDER BY is_default DESC, updated_at DESC
     LIMIT 200`,
    [userId]
  );
  return result.rows.map(toPublic);
}

export async function createConnection(
  userId: string,
  input: CreateConnectionInput
): Promise<PublicConnection> {
  const baseUrl = resolveConnectionBaseUrl(input.provider, input.baseUrl);
  const encrypted = encryptString(input.apiKey);
  const keyLast4 = lastFour(input.apiKey);
  const id = generateId("aiconn");

  return withTransaction(async (client) => {
    if (input.isDefault) {
      await clearOtherDefaults(client, userId);
    }
    const result = await client.query<ConnectionRow>(
      `INSERT INTO ai_connections
         (id, user_id, provider, label, base_url, model, api_key_encrypted, key_last4, is_default)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING id, provider, label, base_url, model, key_last4, is_default, created_at, updated_at`,
      [
        id,
        userId,
        input.provider,
        input.label ?? null,
        baseUrl,
        input.model,
        encrypted,
        keyLast4,
        Boolean(input.isDefault)
      ]
    );
    return toPublic(result.rows[0]);
  });
}

export async function updateConnection(
  userId: string,
  id: string,
  input: UpdateConnectionInput
): Promise<PublicConnection | null> {
  return withTransaction(async (client) => {
    const existing = await client.query<{ provider: string }>(
      "SELECT provider FROM ai_connections WHERE id = $1 AND user_id = $2",
      [id, userId]
    );
    if (existing.rowCount === 0) {
      return null;
    }

    if (input.isDefault) {
      await clearOtherDefaults(client, userId, id);
    }

    const sets: string[] = [];
    const params: unknown[] = [];
    const push = (column: string, value: unknown) => {
      params.push(value);
      sets.push(`${column} = $${params.length}`);
    };

    if (input.label !== undefined) push("label", input.label || null);
    if (input.model !== undefined) push("model", input.model);
    if (input.baseUrl !== undefined) {
      const provider = existing.rows[0].provider as AiProvider;
      push("base_url", resolveConnectionBaseUrl(provider, input.baseUrl));
    }
    if (input.apiKey !== undefined) {
      push("api_key_encrypted", encryptString(input.apiKey));
      push("key_last4", lastFour(input.apiKey));
    }
    if (input.isDefault !== undefined) push("is_default", input.isDefault);
    sets.push("updated_at = NOW()");

    params.push(id, userId);
    const result = await client.query<ConnectionRow>(
      `UPDATE ai_connections SET ${sets.join(", ")}
       WHERE id = $${params.length - 1} AND user_id = $${params.length}
       RETURNING id, provider, label, base_url, model, key_last4, is_default, created_at, updated_at`,
      params
    );
    return result.rowCount === 0 ? null : toPublic(result.rows[0]);
  });
}

export async function setDefaultConnection(
  userId: string,
  id: string
): Promise<PublicConnection | null> {
  return withTransaction(async (client) => {
    await clearOtherDefaults(client, userId, id);
    const result = await client.query<ConnectionRow>(
      `UPDATE ai_connections SET is_default = TRUE, updated_at = NOW()
       WHERE id = $1 AND user_id = $2
       RETURNING id, provider, label, base_url, model, key_last4, is_default, created_at, updated_at`,
      [id, userId]
    );
    return result.rowCount === 0 ? null : toPublic(result.rows[0]);
  });
}

export async function deleteConnection(userId: string, id: string): Promise<boolean> {
  const result = await query(
    "DELETE FROM ai_connections WHERE id = $1 AND user_id = $2",
    [id, userId]
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * Resolve a usable cloud connection for a chat request. With `connectionId`,
 * returns that specific connection; otherwise the user's default (if any).
 * Returns null when no matching connection exists. Includes the decrypted key,
 * so this must only be used server-side.
 */
export async function resolveCloudConnection(
  userId: string,
  connectionId?: string
): Promise<ResolvedCloudConnection | null> {
  const params: unknown[] = [userId];
  let where = "user_id = $1";
  if (connectionId) {
    params.push(connectionId);
    where += ` AND id = $${params.length}`;
  } else {
    where += " AND is_default = TRUE";
  }

  const result = await query<{ id: string; base_url: string; model: string; api_key_encrypted: string }>(
    `SELECT id, base_url, model, api_key_encrypted FROM ai_connections WHERE ${where} LIMIT 1`,
    params
  );
  if (result.rowCount === 0) {
    return null;
  }

  const row = result.rows[0];
  const apiKey = decryptString(row.api_key_encrypted);
  if (!apiKey) {
    // Key could not be decrypted (e.g. CREDENTIALS_ENCRYPTION_KEY rotated).
    return null;
  }
  return { id: row.id, baseUrl: row.base_url, apiKey, model: row.model };
}
