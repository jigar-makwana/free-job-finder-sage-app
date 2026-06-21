import { query } from "../db/pool.js";
import { config } from "../config.js";
import { generateId } from "../lib/ids.js";
import { aiEmbed, toVectorLiteral } from "../lib/ai.js";
import { decryptString, encryptString } from "../lib/crypto.js";
import { serviceUnavailable } from "../lib/httpError.js";

export type MemoryType = "semantic" | "episodic" | "working";

export type MemoryInput = {
  type: MemoryType;
  content: string;
  metadata?: Record<string, unknown>;
  source?: string;
  confidence?: number;
};

export type MemoryItem = {
  id: string;
  type: MemoryType;
  content: string;
  metadata: Record<string, unknown>;
  source: string | null;
  confidence: number | null;
  createdAt: Date;
  updatedAt: Date;
};

export type ScoredMemory = MemoryItem & { score: number };

export type SemanticMemoryStatus = {
  enabled: boolean;
  configured: boolean;
  status: "disabled" | "healthy" | "degraded";
  backend: typeof config.embedBackend;
  model: string | null;
  expectedDimensions: number;
  details: string;
  embedding: {
    status: "ok" | "failed" | "skipped";
    dimensions: number | null;
    error?: string;
  };
  store: {
    status: "ok" | "failed" | "skipped";
    itemCount: number | null;
    error?: string;
  };
};

type MemoryRow = {
  id: string;
  type: MemoryType;
  content: string;
  metadata: Record<string, unknown>;
  source: string | null;
  confidence: number | null;
  created_at: Date;
  updated_at: Date;
};

function rowToItem(row: MemoryRow): MemoryItem {
  return {
    id: row.id,
    type: row.type,
    content: decryptString(row.content),
    metadata: row.metadata ?? {},
    source: row.source,
    confidence: row.confidence,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function safeErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > 300 ? `${message.slice(0, 300)}...` : message;
}

export function assertEmbeddingDimensions(embedding: number[], usage = "embedding"): void {
  const expected = config.embeddingDimensions;
  if (!embedding.every(Number.isFinite)) {
    throw serviceUnavailable("Embedding response contained non-numeric values", {
      backend: config.embedBackend,
      model: config.embeddingModel,
      usage
    });
  }
  if (embedding.length !== expected) {
    throw serviceUnavailable("Embedding dimension mismatch", {
      expected,
      received: embedding.length,
      backend: config.embedBackend,
      model: config.embeddingModel,
      usage
    });
  }
}

export async function getSemanticMemoryStatus(userId: string): Promise<SemanticMemoryStatus> {
  const base = {
    enabled: config.memoryEnabled,
    configured: Boolean(config.embeddingModel),
    backend: config.embedBackend,
    model: config.embeddingModel || null,
    expectedDimensions: config.embeddingDimensions
  };

  if (!config.memoryEnabled) {
    return {
      ...base,
      status: "disabled",
      details: config.embeddingModel
        ? "Semantic memory is disabled by configuration."
        : "Semantic memory is disabled because no embedding model is configured.",
      embedding: { status: "skipped", dimensions: null },
      store: { status: "skipped", itemCount: null }
    };
  }

  let embedding: SemanticMemoryStatus["embedding"];
  try {
    const vector = await aiEmbed("semantic memory health check");
    assertEmbeddingDimensions(vector, "health_check");
    embedding = { status: "ok", dimensions: vector.length };
  } catch (error) {
    embedding = { status: "failed", dimensions: null, error: safeErrorMessage(error) };
  }

  let store: SemanticMemoryStatus["store"];
  try {
    const result = await query<{ count: string }>(
      "SELECT COUNT(*)::int AS count FROM memory_items WHERE user_id = $1",
      [userId]
    );
    store = { status: "ok", itemCount: Number(result.rows[0]?.count ?? 0) };
  } catch (error) {
    store = { status: "failed", itemCount: null, error: safeErrorMessage(error) };
  }

  const healthy = embedding.status === "ok" && store.status === "ok";
  return {
    ...base,
    status: healthy ? "healthy" : "degraded",
    details: healthy
      ? "Semantic memory is ready."
      : "Semantic memory is configured but one or more runtime checks failed.",
    embedding,
    store
  };
}

/** Embed `content` and persist it as a memory item for the user. */
export async function saveMemory(userId: string, input: MemoryInput): Promise<MemoryItem> {
  const embedding = await aiEmbed(config.embedDocumentPrefix + input.content);
  assertEmbeddingDimensions(embedding, "write");
  const id = generateId("mem");
  const result = await query<MemoryRow>(
    `INSERT INTO memory_items (id, user_id, type, content, metadata, source, confidence, embedding)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8::vector)
     RETURNING id, type, content, metadata, source, confidence, created_at, updated_at`,
    [
      id,
      userId,
      input.type,
      // Embedding was computed above from the plaintext; the stored content is
      // encrypted at rest and decrypted in rowToItem on read.
      encryptString(input.content),
      JSON.stringify(input.metadata ?? {}),
      input.source ?? null,
      input.confidence ?? null,
      toVectorLiteral(embedding)
    ]
  );
  return rowToItem(result.rows[0]);
}

/**
 * Embed `queryText` and return the user's most similar memories above
 * `minScore` (cosine similarity, 0..1). Returns [] when memory is empty.
 */
export async function searchMemory(
  userId: string,
  queryText: string,
  topK = config.memoryTopK,
  minScore = config.memoryMinScore
): Promise<ScoredMemory[]> {
  const embedding = await aiEmbed(config.embedQueryPrefix + queryText);
  assertEmbeddingDimensions(embedding, "search");
  const result = await query<MemoryRow & { score: number }>(
    `SELECT id, type, content, metadata, source, confidence, created_at, updated_at,
            1 - (embedding <=> $1::vector) AS score
     FROM memory_items
     WHERE user_id = $2
     ORDER BY embedding <=> $1::vector
     LIMIT $3`,
    [toVectorLiteral(embedding), userId, topK]
  );
  return result.rows
    .map((row) => ({ ...rowToItem(row), score: Number(row.score) }))
    .filter((item) => item.score >= minScore);
}

export async function listRecentMemories(userId: string, limit = 20): Promise<MemoryItem[]> {
  const result = await query<MemoryRow>(
    `SELECT id, type, content, metadata, source, confidence, created_at, updated_at
     FROM memory_items
     WHERE user_id = $1
     ORDER BY created_at DESC
     LIMIT $2`,
    [userId, limit]
  );
  return result.rows.map(rowToItem);
}

export async function deleteMemory(userId: string, id: string): Promise<number> {
  const result = await query("DELETE FROM memory_items WHERE user_id = $1 AND id = $2", [userId, id]);
  return result.rowCount ?? 0;
}

export async function clearMemory(userId: string): Promise<number> {
  const result = await query("DELETE FROM memory_items WHERE user_id = $1", [userId]);
  return result.rowCount ?? 0;
}
