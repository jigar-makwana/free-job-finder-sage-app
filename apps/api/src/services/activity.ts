import { query } from "../db/pool.js";
import { config } from "../config.js";

const ACTIVE_WINDOW_MS = 2 * 60 * 1000;

/** Record that a user is currently active (upsert last-seen timestamp). */
export async function touchActivity(userId: string, displayName: string): Promise<void> {
  await query(
    `INSERT INTO user_activity (user_id, display_name, last_seen_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (user_id)
     DO UPDATE SET display_name = EXCLUDED.display_name, last_seen_at = NOW()`,
    [userId, displayName]
  );
}

/** Count users seen within the active window. */
export async function countActiveUsers(): Promise<number> {
  const threshold = new Date(Date.now() - ACTIVE_WINDOW_MS);
  const result = await query<{ count: string }>(
    "SELECT COUNT(*)::int AS count FROM user_activity WHERE last_seen_at >= $1",
    [threshold]
  );
  return Number(result.rows[0]?.count ?? 0);
}

export async function activitySummary() {
  const activeUsers = Math.max(1, await countActiveUsers());
  return {
    activeUsers,
    estimatedPerUserAiShare: Math.max(1, Math.floor(config.aiTotalCapacity / activeUsers)),
    aiTotalCapacity: config.aiTotalCapacity
  };
}
