export const PROFILE_FACT_CATEGORIES = [
  "role_target",
  "skill",
  "industry",
  "location_preference",
  "work_preference",
  "strength",
  "constraint",
  "deal_breaker",
  "resume_evidence",
  "job_search_preference"
] as const;

export const PROFILE_FACT_STATUSES = ["draft", "active", "rejected", "superseded", "expired"] as const;

export const PROFILE_FACT_SOURCE_TYPES = [
  "manual",
  "chat_memory",
  "semantic_memory",
  "resume_base",
  "role_profile",
  "job_feedback"
] as const;

export const PROFILE_FACT_ACTORS = ["user", "ai", "system"] as const;

export const PROFILE_FACT_EVENT_TYPES = [
  "created",
  "activated",
  "edited",
  "rejected",
  "expired",
  "superseded"
] as const;

export type ProfileFactCategory = (typeof PROFILE_FACT_CATEGORIES)[number];
export type ProfileFactStatus = (typeof PROFILE_FACT_STATUSES)[number];
export type ProfileFactSourceType = (typeof PROFILE_FACT_SOURCE_TYPES)[number];
export type ProfileFactActor = (typeof PROFILE_FACT_ACTORS)[number];
export type ProfileFactEventType = (typeof PROFILE_FACT_EVENT_TYPES)[number];

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

function includes<const T extends readonly string[]>(values: T, value: string): value is T[number] {
  return values.includes(value as T[number]);
}

export function isProfileFactCategory(value: string): value is ProfileFactCategory {
  return includes(PROFILE_FACT_CATEGORIES, value);
}

export function isProfileFactStatus(value: string): value is ProfileFactStatus {
  return includes(PROFILE_FACT_STATUSES, value);
}

export function isProfileFactSourceType(value: string): value is ProfileFactSourceType {
  return includes(PROFILE_FACT_SOURCE_TYPES, value);
}

export function isProfileFactActor(value: string): value is ProfileFactActor {
  return includes(PROFILE_FACT_ACTORS, value);
}
