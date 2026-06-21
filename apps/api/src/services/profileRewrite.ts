import { aiChatJson, withFairAiSlot } from "../lib/ai.js";
import type { LocalAiBackend } from "../lib/localAi.js";
import { isProfileFactCategory } from "../lib/profileFactTypes.js";
import { createProfileFact, listProfileFacts, updateProfileFactStatus } from "./profileFacts.js";
import { getUserProfileProjection, type UserProfileProjection } from "./userProfile.js";

/**
 * "Ask AI to fix my profile" — the user gives a free-text instruction and the AI
 * proposes additions + rejections against their CURRENT active facts. Because the
 * user explicitly asked, added facts are user-authored (active) and rejections are
 * applied immediately. The AI can only reject facts that actually exist (ids are
 * validated), so it can't silently wipe the profile.
 */

export type ProfileRewriteResult = {
  added: number;
  rejected: number;
  profile: UserProfileProjection;
};

function safeJson<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch {
    const match = raw.match(/[{[]\s*[\s\S]*[}\]]/);
    if (!match) return null;
    try {
      return JSON.parse(match[0]) as T;
    } catch {
      return null;
    }
  }
}

function factValueText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.label === "string") return record.label;
    if (typeof record.value === "string") return record.value;
  }
  return JSON.stringify(value);
}

export async function rewriteProfileFromInstruction(
  userId: string,
  instruction: string,
  localBackend?: LocalAiBackend
): Promise<ProfileRewriteResult> {
  const facts = await listProfileFacts(userId, { status: "active", limit: 200 });
  const currentFacts = facts.map((fact) => ({
    id: fact.id,
    category: fact.category,
    value: factValueText(fact.value)
  }));

  const reply = await withFairAiSlot(userId, () =>
    aiChatJson(
      [
        {
          role: "system",
          content:
            "You edit a user's profile facts per their instruction. Return ONLY minified JSON " +
            '{"add":[{"category":string,"value":string}],"rejectIds":[string]}. ' +
            "add = new facts the instruction states; each category MUST be one of: role_target, skill, " +
            "industry, location_preference, work_preference, strength, constraint, deal_breaker, " +
            "job_search_preference. rejectIds = ids (from currentFacts) of facts the instruction wants " +
            "removed or that now contradict it. Only change what the instruction implies; do NOT invent " +
            'unrelated facts. If nothing should change, return {"add":[],"rejectIds":[]}.'
        },
        {
          role: "user",
          content: JSON.stringify({ instruction: instruction.slice(0, 2000), currentFacts })
        }
      ],
      undefined,
      localBackend
    )
  );

  const parsed = safeJson<{ add?: unknown[]; rejectIds?: unknown[] }>(reply) ?? {};
  const validIds = new Set(facts.map((fact) => fact.id));

  let added = 0;
  for (const candidate of (Array.isArray(parsed.add) ? parsed.add : []).slice(0, 12)) {
    if (!candidate || typeof candidate !== "object") continue;
    const category = (candidate as { category?: unknown }).category;
    const value = (candidate as { value?: unknown }).value;
    if (typeof category !== "string" || !isProfileFactCategory(category)) continue;
    if (typeof value !== "string" || !value.trim()) continue;
    try {
      await createProfileFact(userId, {
        category,
        value: value.trim().slice(0, 200),
        createdBy: "user",
        sources: [{ sourceType: "manual", sourceLabel: "AI profile rewrite" }]
      });
      added += 1;
    } catch {
      // skip sensitive/invalid
    }
  }

  let rejected = 0;
  for (const id of (Array.isArray(parsed.rejectIds) ? parsed.rejectIds : []).slice(0, 50)) {
    if (typeof id !== "string" || !validIds.has(id)) continue;
    try {
      await updateProfileFactStatus(userId, id, "rejected", "user", "AI profile rewrite");
      rejected += 1;
    } catch {
      // skip
    }
  }

  return { added, rejected, profile: await getUserProfileProjection(userId) };
}
