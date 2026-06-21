import { query } from "../db/pool.js";
import { generateId } from "../lib/ids.js";

export type AppEventLevel = "info" | "warn" | "error";

export type AppEventInput = {
  userId?: string | null;
  service: string;
  level: AppEventLevel;
  event: string;
  message: string;
  metadata?: Record<string, unknown>;
};

export async function recordAppEvent(input: AppEventInput): Promise<void> {
  await query(
    `INSERT INTO app_events (id, user_id, service, level, event, message, metadata)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
    [
      generateId("evt"),
      input.userId ?? null,
      input.service,
      input.level,
      input.event,
      input.message,
      JSON.stringify(input.metadata ?? {})
    ]
  );
}

export async function recordAppEventSafe(input: AppEventInput): Promise<void> {
  try {
    await recordAppEvent(input);
  } catch (error) {
    console.warn(
      "App event record failed:",
      error instanceof Error ? error.message : error
    );
  }
}
