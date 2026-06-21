import { query } from "../db/pool.js";
import { generateId } from "../lib/ids.js";

type BlacklistedCompanyRow = {
  id: string;
  user_id: string;
  company_name: string;
  company_normalized: string;
  reason: string | null;
  created_at: Date;
};

export function normalizeCompanyName(companyName: string): string {
  return companyName
    .toLowerCase()
    .replace(/&/g, "and")
    .replace(/[^a-z0-9]+/g, "")
    .trim();
}

function cleanCompanyName(companyName: string): string {
  return companyName.trim().replace(/\s+/g, " ").slice(0, 200);
}

function mapRow(row: BlacklistedCompanyRow) {
  return {
    id: row.id,
    userId: row.user_id,
    companyName: row.company_name,
    companyNormalized: row.company_normalized,
    reason: row.reason || "",
    createdAt: row.created_at
  };
}

export async function listBlacklistedCompanies(userId: string) {
  const result = await query<BlacklistedCompanyRow>(
    `SELECT id, user_id, company_name, company_normalized, reason, created_at
       FROM blacklisted_companies
      WHERE user_id = $1
      ORDER BY created_at DESC
      LIMIT 500`,
    [userId]
  );
  return result.rows.map(mapRow);
}

export async function addBlacklistedCompany(
  userId: string,
  companyName: string,
  reason = ""
) {
  const cleaned = cleanCompanyName(companyName);
  const normalized = normalizeCompanyName(cleaned);
  if (!cleaned || !normalized) {
    throw new Error("INVALID_COMPANY");
  }
  const result = await query<BlacklistedCompanyRow>(
    `INSERT INTO blacklisted_companies (
       id, user_id, company_name, company_normalized, reason, created_at
     ) VALUES ($1, $2, $3, $4, $5, NOW())
     ON CONFLICT (user_id, company_normalized)
     DO UPDATE SET
       company_name = EXCLUDED.company_name,
       reason = COALESCE(NULLIF(EXCLUDED.reason, ''), blacklisted_companies.reason)
     RETURNING id, user_id, company_name, company_normalized, reason, created_at`,
    [generateId("blacklist"), userId, cleaned, normalized, reason.trim().slice(0, 500)]
  );
  return mapRow(result.rows[0]);
}

export async function removeBlacklistedCompany(userId: string, id: string): Promise<boolean> {
  const result = await query("DELETE FROM blacklisted_companies WHERE user_id = $1 AND id = $2", [
    userId,
    id
  ]);
  return (result.rowCount ?? 0) > 0;
}

export async function blacklistedNormalizedCompanies(userId: string): Promise<Set<string>> {
  const result = await query<{ company_normalized: string }>(
    "SELECT company_normalized FROM blacklisted_companies WHERE user_id = $1",
    [userId]
  );
  return new Set(result.rows.map((row) => row.company_normalized));
}
