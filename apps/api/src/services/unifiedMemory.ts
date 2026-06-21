import { config } from "../config.js";
import type { ProfileFactCategory } from "../lib/profileFactTypes.js";
import { searchMemory, type ScoredMemory } from "./memory.js";
import { getUserProfileProjection, type UserProfileProjection } from "./userProfile.js";

/**
 * Shared, task-aware unified-memory context builder.
 *
 * One place that merges the user's durable profile (active facts only) with
 * relevant **semantic-memory hits** (pgvector, when a `query` is given and
 * `MEMORY_ENABLED`), shaped per AI task so each prompt stays bounded. Chat,
 * Smart Search, and Resume Lab all read from here instead of re-deriving their
 * own context. Best-effort: a failure in either source degrades to empty rather
 * than failing the task.
 */

export type UnifiedMemoryTask =
  | "chat"
  | "smart_search"
  | "resume_review"
  | "resume_rewrite"
  | "cover_letter";

/** Pure profile-only shaping result. */
export type ShapedProfileContext = {
  /** Compact, newline-separated "Section: a, b, c" lines of active facts. */
  profileSummary: string;
  /** How many active facts were included. */
  factCount: number;
};

export type UnifiedMemoryContext = ShapedProfileContext & {
  /** Raw semantic-memory hits (empty unless a query is given and memory is enabled). */
  memories: ScoredMemory[];
  /** Formatted, bounded semantic-memory block (empty when no hits). */
  memoryText: string;
  /** Profile summary + memory block combined into one bounded prompt block. */
  contextText: string;
};

export type BuildContextOptions = {
  /** Caps the profile summary length. */
  maxChars?: number;
  /** When set (and `MEMORY_ENABLED`), semantic memory is searched for these terms. */
  query?: string;
  /** Caps the formatted semantic-memory block length. */
  memoryMaxChars?: number;
};

// Which fact categories matter for each task. "all" = every category.
const TASK_CATEGORIES: Record<UnifiedMemoryTask, ProfileFactCategory[] | "all"> = {
  chat: "all",
  smart_search: [
    "role_target",
    "skill",
    "industry",
    "location_preference",
    "work_preference",
    "constraint",
    "deal_breaker",
    "job_search_preference"
  ],
  resume_review: ["role_target", "skill", "strength", "industry", "resume_evidence", "work_preference"],
  resume_rewrite: ["role_target", "skill", "strength", "industry", "resume_evidence", "work_preference"],
  cover_letter: ["role_target", "skill", "strength", "industry", "work_preference"]
};

const DEFAULT_MAX_CHARS = 1200;
const DEFAULT_MEMORY_CHARS = 1500;
const MAX_FACTS_PER_SECTION = 6;

/** Pure projection → task-shaped profile context (active facts only). Exported for tests. */
export function shapeUnifiedMemoryContext(
  projection: UserProfileProjection,
  task: UnifiedMemoryTask,
  maxChars = DEFAULT_MAX_CHARS
): ShapedProfileContext {
  const allow = TASK_CATEGORIES[task];
  const sections =
    allow === "all"
      ? projection.sections
      : projection.sections.filter((section) => allow.includes(section.category));

  let factCount = 0;
  const lines: string[] = [];
  for (const section of sections) {
    const active = section.facts.filter((fact) => fact.status === "active").slice(0, MAX_FACTS_PER_SECTION);
    if (active.length === 0) continue;
    factCount += active.length;
    lines.push(`${section.title}: ${active.map((fact) => fact.text).join(", ")}`);
  }

  let profileSummary = lines.join("\n");
  if (profileSummary.length > maxChars) {
    profileSummary = `${profileSummary.slice(0, maxChars).trimEnd()}\n...`;
  }
  return { profileSummary, factCount };
}

/** Format semantic-memory hits into a bounded, numbered block. Exported for tests. */
export function formatMemoryHits(memories: ScoredMemory[], maxChars = DEFAULT_MEMORY_CHARS): string {
  if (memories.length === 0) return "";
  const text = memories
    .map((memory, index) => `${index + 1}. (${memory.type}, score=${memory.score.toFixed(2)}) ${memory.content}`)
    .join("\n");
  return text.length > maxChars ? `${text.slice(0, maxChars).trimEnd()}\n...` : text;
}

/** Combine the profile summary and memory block into one prompt block. Exported for tests. */
export function combineContext(profileSummary: string, memoryText: string): string {
  const parts: string[] = [];
  if (profileSummary) parts.push(profileSummary);
  if (memoryText) parts.push(`Relevant memory:\n${memoryText}`);
  return parts.join("\n\n");
}

/** Semantic-memory search, gated on config + a query. Best-effort (returns []). */
async function retrieveMemories(userId: string, query?: string): Promise<ScoredMemory[]> {
  if (!config.memoryEnabled || !query || !query.trim()) return [];
  try {
    return await searchMemory(userId, query, config.memoryTopK, config.memoryMinScore);
  } catch (error) {
    console.warn(
      "Unified memory semantic search skipped:",
      error instanceof Error ? error.message : error
    );
    return [];
  }
}

export async function buildUnifiedMemoryContext(
  userId: string,
  task: UnifiedMemoryTask,
  options: BuildContextOptions = {}
): Promise<UnifiedMemoryContext> {
  let shaped: ShapedProfileContext = { profileSummary: "", factCount: 0 };
  try {
    const projection = await getUserProfileProjection(userId);
    shaped = shapeUnifiedMemoryContext(projection, task, options.maxChars ?? DEFAULT_MAX_CHARS);
  } catch (error) {
    console.warn("Unified memory profile context skipped:", error instanceof Error ? error.message : error);
  }

  const memories = await retrieveMemories(userId, options.query);
  const memoryText = formatMemoryHits(memories, options.memoryMaxChars ?? DEFAULT_MEMORY_CHARS);
  const contextText = combineContext(shaped.profileSummary, memoryText);
  return { ...shaped, memories, memoryText, contextText };
}
