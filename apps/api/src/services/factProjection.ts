import { aiChatJson, withFairAiSlot } from "../lib/ai.js";
import { isProfileFactCategory, type ProfileFactCategory } from "../lib/profileFactTypes.js";
import {
  proposeDraftFact,
  upsertActiveFact,
  type CreateProfileFactInput,
  type ProfileFactSourceInput
} from "./profileFacts.js";

/**
 * Fact projection: turn the user's structured app data into ledger facts so the
 * unified profile builds itself instead of relying on manual entry.
 *
 * - Job Finder **role profiles** → deterministic **active** facts (structured app
 *   data; high precedence). Source `role_profile`, linked to the profile id.
 * - **Resume bases** → AI-extracted **draft** facts the user can confirm. Source
 *   `resume_base`, linked to the base id, with an evidence excerpt.
 *
 * This module imports only `profileFacts` + `lib/ai`, so `roleProfiles` and
 * `resumeLab` can trigger it without an import cycle. All paths are best-effort:
 * a projection failure never breaks the save that triggered it.
 */

// --- Role profile projection (deterministic, active) ---

export type RoleProfileLike = {
  id: string;
  profileName?: string;
  targetRole: string;
  keywords?: string[];
  targetLocation?: string;
  preferredStates?: string[];
};

/** Pure derivation of active facts from a role profile (exported for tests). */
export function deriveRoleProfileFacts(profile: RoleProfileLike): CreateProfileFactInput[] {
  const source = (): ProfileFactSourceInput => ({
    sourceType: "role_profile",
    sourceId: profile.id,
    sourceLabel: profile.profileName || "Job Finder profile"
  });
  const facts: CreateProfileFactInput[] = [];

  const role = profile.targetRole?.trim();
  if (role) {
    facts.push({
      category: "role_target",
      factKey: "target_role",
      value: role,
      createdBy: "system",
      confidence: 0.9,
      sources: [source()]
    });
  }
  for (const keyword of profile.keywords ?? []) {
    const skill = keyword.trim();
    if (skill) {
      facts.push({
        category: "skill",
        factKey: skill,
        value: skill,
        createdBy: "system",
        confidence: 0.7,
        sources: [source()]
      });
    }
  }
  const location = profile.targetLocation?.trim();
  if (location) {
    facts.push({
      category: "location_preference",
      factKey: "target_location",
      value: location,
      createdBy: "system",
      confidence: 0.7,
      sources: [source()]
    });
  }
  for (const state of profile.preferredStates ?? []) {
    const trimmed = state.trim();
    if (trimmed) {
      facts.push({
        category: "location_preference",
        factKey: `state_${trimmed}`,
        value: trimmed,
        createdBy: "system",
        confidence: 0.8,
        sources: [source()]
      });
    }
  }
  return facts;
}

export async function projectRoleProfileFacts(userId: string, profile: RoleProfileLike): Promise<number> {
  let created = 0;
  for (const input of deriveRoleProfileFacts(profile)) {
    try {
      if (await upsertActiveFact(userId, input)) created += 1;
    } catch {
      // skip (e.g. the sensitive-content guard) — one bad fact never aborts the rest
    }
  }
  return created;
}

// --- Resume base projection (AI-extracted, draft) ---

export type ResumeBaseLike = { id: string; label?: string; extractedText: string };

const RESUME_FACT_CATEGORIES = new Set<ProfileFactCategory>([
  "skill",
  "strength",
  "industry",
  "role_target",
  "resume_evidence"
]);

type ResumeFactProposal = { category: ProfileFactCategory; value: string; evidence: string };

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

async function extractResumeFactProposals(text: string): Promise<ResumeFactProposal[]> {
  const reply = await aiChatJson([
    {
      role: "system",
      content:
        "Extract durable career facts from a resume. Return ONLY minified JSON " +
        '{"facts":[{"category":string,"value":string,"evidence":string}]}. ' +
        "category must be one of: skill, strength, industry, role_target, resume_evidence. " +
        "value = a short phrase (a skill, a strength, an industry, a past role title, or a notable " +
        "achievement). evidence = a short supporting quote from the resume. Max 15 facts. " +
        "Do NOT include names, emails, phone numbers, addresses, or any sensitive/contact data."
    },
    { role: "user", content: text.slice(0, 9000) }
  ]);
  const parsed = safeJson<{ facts?: Array<{ category?: string; value?: string; evidence?: string }> }>(reply);
  return (parsed?.facts ?? [])
    .filter(
      (fact): fact is { category: string; value: string; evidence?: string } =>
        Boolean(fact) &&
        typeof fact.value === "string" &&
        fact.value.trim().length > 0 &&
        typeof fact.category === "string" &&
        isProfileFactCategory(fact.category) &&
        RESUME_FACT_CATEGORIES.has(fact.category)
    )
    .slice(0, 15)
    .map((fact) => ({
      category: fact.category as ProfileFactCategory,
      value: fact.value.trim().slice(0, 200),
      evidence: (fact.evidence ?? "").trim().slice(0, 300)
    }));
}

export async function projectResumeBaseFacts(userId: string, base: ResumeBaseLike): Promise<number> {
  if (!base.extractedText.trim()) return 0;
  let proposals: ResumeFactProposal[];
  try {
    proposals = await withFairAiSlot(userId, () => extractResumeFactProposals(base.extractedText));
  } catch {
    return 0;
  }

  let created = 0;
  for (const proposal of proposals) {
    try {
      const fact = await proposeDraftFact(userId, {
        category: proposal.category,
        factKey: proposal.value,
        value: proposal.value,
        createdBy: "ai",
        confidence: 0.6,
        sources: [
          {
            sourceType: "resume_base",
            sourceId: base.id,
            sourceLabel: base.label || "Resume",
            evidenceExcerpt: proposal.evidence || undefined
          }
        ]
      });
      if (fact) created += 1;
    } catch {
      // skip invalid/sensitive proposals
    }
  }
  return created;
}
