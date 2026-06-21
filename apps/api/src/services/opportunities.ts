import { type Db, pool, query, withTransaction } from "../db/pool.js";
import { generateId } from "../lib/ids.js";
import { decryptNullable, encryptNullable } from "../lib/crypto.js";
import { normalizeDateInput, normalizeUrl } from "../lib/text.js";
import { patchNullableDate, patchNullableText, patchNullableUrl } from "../lib/opportunityPatch.js";
import { notFound } from "../lib/httpError.js";
import { getOrCreateCompany } from "./companies.js";
import type { OpportunityPayload } from "../types.js";

export function toApiOpportunity(row: Record<string, unknown>) {
  return {
    id: row.id,
    companyId: row.company_id,
    company: row.company_name,
    title: row.title,
    status: row.status,
    priority: row.priority,
    jobUrl: row.job_url,
    location: row.location,
    nextAction: row.next_action,
    nextActionDue: row.next_action_due,
    decisionNotes: decryptNullable(row.decision_notes as string | null),
    responseDate: row.response_date,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

const SELECT_WITH_COMPANY = `
  SELECT o.*, c.name AS company_name
  FROM opportunities o
  LEFT JOIN companies c ON c.id = o.company_id`;

export async function insertOpportunity(db: Db, userId: string, payload: OpportunityPayload) {
  const company = await getOrCreateCompany(db, userId, payload.company);
  const id = generateId("opp");

  await db.query(
    `INSERT INTO opportunities (
       id, user_id, company_id, title, status, priority, job_url, location,
       next_action, next_action_due, decision_notes, response_date
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [
      id,
      userId,
      company.id,
      payload.title.trim(),
      payload.status.trim(),
      payload.priority?.trim() || null,
      normalizeUrl(payload.jobUrl),
      payload.location?.trim() || null,
      payload.nextAction?.trim() || null,
      normalizeDateInput(payload.nextActionDue),
      encryptNullable(payload.decisionNotes?.trim()),
      normalizeDateInput(payload.responseDate)
    ]
  );

  const inserted = await db.query(`${SELECT_WITH_COMPANY} WHERE o.id = $1`, [id]);
  return toApiOpportunity(inserted.rows[0]);
}

/** Insert many payloads in one transaction; skips entries missing company/title. */
export async function appendOpportunityPayloads(
  userId: string,
  payloads: OpportunityPayload[]
): Promise<number> {
  return withTransaction(async (client) => {
    let created = 0;
    for (const payload of payloads) {
      if (!payload.company?.trim() || !payload.title?.trim()) continue;
      await insertOpportunity(client, userId, payload);
      created += 1;
    }
    return created;
  });
}

export async function listOpportunities(userId: string) {
  const result = await query(`${SELECT_WITH_COMPANY} WHERE o.user_id = $1 ORDER BY o.created_at DESC`, [
    userId
  ]);
  return result.rows.map((row) => toApiOpportunity(row as Record<string, unknown>));
}

export async function getOpportunity(userId: string, id: string) {
  const result = await query(`${SELECT_WITH_COMPANY} WHERE o.user_id = $1 AND o.id = $2 LIMIT 1`, [
    userId,
    id
  ]);
  if (result.rows.length === 0) {
    throw notFound("Opportunity not found");
  }
  return toApiOpportunity(result.rows[0] as Record<string, unknown>);
}

export async function updateOpportunity(
  userId: string,
  id: string,
  patch: Partial<OpportunityPayload>
) {
  const existing = await query("SELECT * FROM opportunities WHERE user_id = $1 AND id = $2 LIMIT 1", [
    userId,
    id
  ]);
  if (existing.rows.length === 0) {
    throw notFound("Opportunity not found");
  }

  const row = existing.rows[0] as Record<string, unknown>;
  let companyId = (row.company_id as string | null) ?? null;
  if (patch.company && patch.company.trim()) {
    companyId = (await getOrCreateCompany(pool, userId, patch.company)).id;
  }

  // Encrypt a newly-provided note; otherwise keep the already-encrypted stored
  // value verbatim so we never double-encrypt it.
  const decisionNotes =
    patch.decisionNotes !== undefined
      ? encryptNullable(patch.decisionNotes.trim())
      : (row.decision_notes as string | null);

  await query(
    `UPDATE opportunities SET
       company_id = $1, title = $2, status = $3, priority = $4, job_url = $5,
       location = $6, next_action = $7, next_action_due = $8, decision_notes = $9,
       response_date = $10, updated_at = NOW()
     WHERE user_id = $11 AND id = $12`,
    [
      companyId,
      patch.title?.trim() ?? (row.title as string),
      patch.status?.trim() ?? (row.status as string),
      patchNullableText(patch.priority, row.priority as string | null),
      patchNullableUrl(patch.jobUrl, row.job_url as string | null),
      patchNullableText(patch.location, row.location as string | null),
      patchNullableText(patch.nextAction, row.next_action as string | null),
      patchNullableDate(patch.nextActionDue, row.next_action_due as string | null),
      decisionNotes,
      patchNullableDate(patch.responseDate, row.response_date as string | null),
      userId,
      id
    ]
  );

  return getOpportunity(userId, id);
}

export async function deleteOpportunity(userId: string, id: string): Promise<number> {
  const result = await query("DELETE FROM opportunities WHERE user_id = $1 AND id = $2", [userId, id]);
  return result.rowCount ?? 0;
}

/** Replace all of a user's opportunities/companies from an imported document. */
export async function replaceFromJson(
  userId: string,
  input: { opportunities?: OpportunityPayload[]; companies?: { name: string }[] }
): Promise<void> {
  await withTransaction(async (client) => {
    await client.query("DELETE FROM opportunities WHERE user_id = $1", [userId]);
    await client.query("DELETE FROM companies WHERE user_id = $1", [userId]);

    const opportunities = input.opportunities ?? [];
    const names = Array.from(
      new Set(
        [...opportunities.map((o) => o.company), ...(input.companies ?? []).map((c) => c.name)].map(
          (name) => name.trim()
        )
      )
    ).filter(Boolean);

    for (const name of names) {
      await getOrCreateCompany(client, userId, name);
    }
    for (const opp of opportunities) {
      if (!opp.company?.trim() || !opp.title?.trim()) continue;
      await insertOpportunity(client, userId, opp);
    }
  });
}

const DUMMY_PATTERNS = ["demo", "dummy", "test", "sample", "practice"];

export async function cleanupDummyData(userId: string) {
  const titleConditions = DUMMY_PATTERNS.map((_, i) => `title ILIKE $${i + 2}`);
  const likeValues = DUMMY_PATTERNS.map((p) => `%${p}%`);

  const companyResult = await query<{ id: string }>(
    `SELECT id FROM companies
     WHERE user_id = $1 AND (${DUMMY_PATTERNS.map((_, i) => `name ILIKE $${i + 2}`).join(" OR ")})`,
    [userId, ...likeValues]
  );
  const companyIds = companyResult.rows.map((r) => r.id);

  // decision_notes is encrypted at rest, so it can no longer be matched with
  // ILIKE here; dummy detection now keys on title and company name only.
  const opportunityDelete = await query(
    `DELETE FROM opportunities
     WHERE user_id = $1 AND (
       ${titleConditions.join(" OR ")}
       OR company_id = ANY($${DUMMY_PATTERNS.length + 2}::text[])
     )`,
    [userId, ...likeValues, companyIds]
  );

  const companyDelete = await query(
    `DELETE FROM companies
     WHERE user_id = $1 AND (
       id = ANY($2::text[])
       OR NOT EXISTS (
         SELECT 1 FROM opportunities o WHERE o.user_id = $1 AND o.company_id = companies.id
       )
     )`,
    [userId, companyIds]
  );

  return {
    opportunities: opportunityDelete.rowCount ?? 0,
    companies: companyDelete.rowCount ?? 0
  };
}

/** A compact text summary of recent opportunities for AI context. */
export async function buildRecentOpportunityContext(userId: string): Promise<string> {
  const result = await query(
    `SELECT o.title, o.status, o.priority, o.location, o.next_action, c.name AS company_name
     FROM opportunities o
     LEFT JOIN companies c ON c.id = o.company_id
     WHERE o.user_id = $1
     ORDER BY o.updated_at DESC
     LIMIT 25`,
    [userId]
  );

  if (result.rows.length === 0) {
    return "No opportunities are tracked yet.";
  }

  return result.rows
    .map((row, idx) => {
      const company = String(row.company_name ?? "Unknown company");
      const title = String(row.title ?? "Untitled role");
      const status = String(row.status ?? "Saved");
      const priority = String(row.priority ?? "Medium");
      const location = String(row.location ?? "");
      const nextAction = String(row.next_action ?? "");
      return `${idx + 1}. ${company} | ${title} | status=${status} | priority=${priority}${
        location ? ` | location=${location}` : ""
      }${nextAction ? ` | nextAction=${nextAction}` : ""}`;
    })
    .join("\n");
}
