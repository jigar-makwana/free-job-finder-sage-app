import { type Db, query } from "../db/pool.js";
import { generateId } from "../lib/ids.js";
import { safeLower } from "../lib/text.js";

export type Company = { id: string; name: string };

/** Find a company by normalized name for the user, creating it if absent. */
export async function getOrCreateCompany(
  db: Db,
  userId: string,
  companyName: string
): Promise<Company> {
  const normalizedName = safeLower(companyName);
  const existing = await db.query(
    "SELECT id, name FROM companies WHERE user_id = $1 AND name_normalized = $2 LIMIT 1",
    [userId, normalizedName]
  );
  if (existing.rows.length > 0) {
    return existing.rows[0] as Company;
  }

  const id = generateId("company");
  await db.query(
    `INSERT INTO companies (id, user_id, name, name_normalized)
     VALUES ($1, $2, $3, $4)`,
    [id, userId, companyName.trim(), normalizedName]
  );
  return { id, name: companyName.trim() };
}

export async function listCompanies(userId: string) {
  const result = await query(
    `SELECT id, name, created_at, updated_at
     FROM companies
     WHERE user_id = $1
     ORDER BY created_at DESC`,
    [userId]
  );
  return result.rows;
}
