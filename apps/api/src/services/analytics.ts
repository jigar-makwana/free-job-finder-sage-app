import { query } from "../db/pool.js";

export async function stageCounts(userId: string) {
  const result = await query(
    `SELECT status, COUNT(*)::int AS count
     FROM opportunities
     WHERE user_id = $1
     GROUP BY status
     ORDER BY count DESC`,
    [userId]
  );
  return result.rows;
}

export async function responseTimes(userId: string) {
  const result = await query(
    `SELECT
       c.name AS company,
       ROUND(AVG(EXTRACT(EPOCH FROM ((o.response_date::timestamp) - o.created_at)) / 86400)::numeric, 2) AS days
     FROM opportunities o
     JOIN companies c ON c.id = o.company_id
     WHERE o.user_id = $1
       AND o.response_date IS NOT NULL
       AND (o.response_date::timestamp) >= o.created_at
     GROUP BY c.name
     ORDER BY days DESC`,
    [userId]
  );
  return result.rows;
}
