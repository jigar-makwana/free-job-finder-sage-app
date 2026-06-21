import { query } from "../db/pool.js";
import { decryptNullable, encryptNullable } from "../lib/crypto.js";

/**
 * Per-user custom AI filtering criteria.
 *
 * A user can upload/paste a free-text prompt describing extra, stricter rules for
 * which job postings are worth surfacing (e.g. "reject anything that says no
 * sponsorship", salary floors, must-have skills). The smart-search AI review
 * (see {@link ../services/smartSearch.ts}) injects this text as ADDITIONAL strict
 * gates on top of the built-in role-fit / US-only / clearance gates. Stored
 * encrypted at rest (it can contain personal info such as immigration status).
 */

// Hard cap so a giant pasted document can't blow past the local model's context
// window (llama.cpp runs at ctx-size 8192) once the posting body is also included.
export const CRITERIA_MAX_CHARS = 6000;

export type SmartSearchCriteria = {
  criteria: string;
  enabled: boolean;
  sourceName: string | null;
  updatedAt: Date | null;
};

type CriteriaRow = {
  criteria: string | null;
  enabled: boolean;
  source_name: string | null;
  updated_at: Date | null;
};

const EMPTY: SmartSearchCriteria = { criteria: "", enabled: true, sourceName: null, updatedAt: null };

/** The user's saved criteria for the settings UI (decrypted). Never null — returns EMPTY. */
export async function getCriteria(userId: string): Promise<SmartSearchCriteria> {
  const result = await query<CriteriaRow>(
    "SELECT criteria, enabled, source_name, updated_at FROM smart_search_criteria WHERE user_id = $1 LIMIT 1",
    [userId]
  );
  const row = result.rows[0];
  if (!row) return EMPTY;
  return {
    criteria: decryptNullable(row.criteria) ?? "",
    enabled: row.enabled,
    sourceName: row.source_name,
    updatedAt: row.updated_at
  };
}

export type SaveCriteriaInput = {
  criteria: string;
  enabled?: boolean;
  sourceName?: string | null;
};

/** Upsert the user's criteria (one row per user). Trims + caps length, encrypts at rest. */
export async function saveCriteria(userId: string, input: SaveCriteriaInput): Promise<SmartSearchCriteria> {
  const trimmed = (input.criteria || "").trim().slice(0, CRITERIA_MAX_CHARS);
  const enabled = input.enabled ?? true;
  const sourceName = (input.sourceName || "").trim().slice(0, 200) || null;
  await query(
    `INSERT INTO smart_search_criteria (user_id, criteria, enabled, source_name, updated_at)
     VALUES ($1, $2, $3, $4, NOW())
     ON CONFLICT (user_id)
     DO UPDATE SET criteria = EXCLUDED.criteria, enabled = EXCLUDED.enabled,
                   source_name = EXCLUDED.source_name, updated_at = NOW()`,
    [userId, encryptNullable(trimmed), enabled, sourceName]
  );
  return getCriteria(userId);
}

/**
 * The criteria text the AI review should apply for this user, or "" when the user
 * has none or has it disabled. Fetched once per smart-search cycle and threaded into
 * every {@link ../services/smartSearch.ts aiReviewListing} call.
 */
export async function getActiveCriteriaText(userId: string): Promise<string> {
  const { criteria, enabled } = await getCriteria(userId);
  return enabled ? criteria.trim() : "";
}
