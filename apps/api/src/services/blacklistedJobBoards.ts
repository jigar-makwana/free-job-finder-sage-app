import { query } from "../db/pool.js";
import { generateId } from "../lib/ids.js";

/**
 * Per-user blacklist of shady / unwanted job boards & sources.
 *
 * A "board" is identified by a stable `key`: the provider name when the listing
 * came from a known aggregator/ATS (adzuna, linkedin, greenhouse, ...), the
 * `<provider>:search` pseudo-source, or otherwise the source/apply hostname
 * (e.g. shadyjobs.com). The same derivation is used both when the user blacklists
 * a board from a matched job and when filtering listings, so they always agree.
 */

type Row = {
  id: string;
  user_id: string;
  board_key: string;
  board_label: string;
  reason: string | null;
  created_at: Date;
};

const PROVIDER_LABELS: Record<string, string> = {
  adzuna: "Adzuna",
  remotive: "Remotive",
  arbeitnow: "Arbeitnow",
  jobicy: "Jobicy",
  linkedin: "LinkedIn",
  indeed: "Indeed",
  glassdoor: "Glassdoor",
  greenhouse: "Greenhouse",
  lever: "Lever",
  ashby: "Ashby",
  smartrecruiters: "SmartRecruiters",
  workable: "Workable",
  recruitee: "Recruitee",
  workday: "Workday"
};

/** Derive the stable board key + display label for a listing. Mirrors the UI's sourceLabel. */
export function boardIdentity(
  provider?: string | null,
  sourceUrl?: string | null,
  url?: string | null
): { key: string; label: string } {
  const p = String(provider ?? "").trim().toLowerCase();
  if (p && p !== "generic" && p !== "crawler" && PROVIDER_LABELS[p]) {
    return { key: p, label: PROVIDER_LABELS[p] };
  }

  const su = String(sourceUrl ?? "").trim();
  const pseudo = su.match(/^([a-z0-9_-]+):search$/i)?.[1]?.toLowerCase();
  if (pseudo && PROVIDER_LABELS[pseudo]) {
    return { key: pseudo, label: PROVIDER_LABELS[pseudo] };
  }

  const raw = su && !su.includes(":search") ? su : String(url ?? "").trim();
  if (raw) {
    try {
      const host = new URL(raw).hostname.replace(/^www\./, "").toLowerCase();
      if (host) return { key: host, label: host };
    } catch {
      /* not a URL */
    }
  }
  if (p) return { key: p, label: String(provider) };
  return { key: "", label: "" };
}

function mapRow(row: Row) {
  return {
    id: row.id,
    boardKey: row.board_key,
    boardLabel: row.board_label,
    reason: row.reason || "",
    createdAt: row.created_at
  };
}

export async function listBlacklistedJobBoards(userId: string) {
  const result = await query<Row>(
    `SELECT id, user_id, board_key, board_label, reason, created_at
       FROM blacklisted_job_boards
      WHERE user_id = $1
      ORDER BY created_at DESC
      LIMIT 500`,
    [userId]
  );
  return result.rows.map(mapRow);
}

export async function addBlacklistedJobBoard(
  userId: string,
  key: string,
  label: string,
  reason = ""
) {
  const boardKey = key.trim().toLowerCase().slice(0, 200);
  const boardLabel = (label.trim() || boardKey).slice(0, 200);
  if (!boardKey) throw new Error("INVALID_BOARD");
  const result = await query<Row>(
    `INSERT INTO blacklisted_job_boards (id, user_id, board_key, board_label, reason, created_at)
     VALUES ($1, $2, $3, $4, $5, NOW())
     ON CONFLICT (user_id, board_key)
     DO UPDATE SET board_label = EXCLUDED.board_label,
                   reason = COALESCE(NULLIF(EXCLUDED.reason, ''), blacklisted_job_boards.reason)
     RETURNING id, user_id, board_key, board_label, reason, created_at`,
    [generateId("blboard"), userId, boardKey, boardLabel, reason.trim().slice(0, 500)]
  );
  return mapRow(result.rows[0]);
}

export async function removeBlacklistedJobBoard(userId: string, id: string): Promise<boolean> {
  const result = await query(
    "DELETE FROM blacklisted_job_boards WHERE user_id = $1 AND id = $2",
    [userId, id]
  );
  return (result.rowCount ?? 0) > 0;
}

/** The set of blacklisted board keys for a user (for filtering listings). */
export async function blacklistedBoardKeys(userId: string): Promise<Set<string>> {
  const result = await query<{ board_key: string }>(
    "SELECT board_key FROM blacklisted_job_boards WHERE user_id = $1",
    [userId]
  );
  return new Set(result.rows.map((row) => row.board_key));
}
