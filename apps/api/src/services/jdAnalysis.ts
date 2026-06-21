import { aiChatJson, withFairAiSlot } from "../lib/ai.js";
import type { LocalAiBackend } from "../lib/localAi.js";
import { isProfileFactCategory, type ProfileFactCategory } from "../lib/profileFactTypes.js";
import { buildUnifiedMemoryContext } from "./unifiedMemory.js";

/**
 * Dedicated long-JD analysis. A pasted job description is analyzed in a single
 * structured pass — NOT stuffed into normal chat history — using the candidate's
 * unified profile as compact context. Returns explainable sections instead of a
 * free-form chat answer.
 */

export type JdAnalysisInput = {
  jobDescription: string;
  roleTarget?: string;
  company?: string;
  localBackend?: LocalAiBackend;
};

export type SuggestedFact = { category: ProfileFactCategory; value: string };

export type JdAnalysis = {
  matchScore: number; // 0-100
  matchReason: string;
  mustHaves: string[];
  niceToHaves: string[];
  gaps: string[];
  resumeBullets: string[];
  coverLetterAngle: string;
  suggestedFacts: SuggestedFact[];
  inputChars: number;
  analyzedChars: number;
  truncated: boolean;
  truncatedAt: number | null;
  notice?: string;
};

export const JD_CHARS = 12000;
const MAX_ITEMS = 8;

export function jdAnalysisInputMetadata(jobDescription: string) {
  const inputChars = jobDescription.length;
  const analyzedChars = Math.min(inputChars, JD_CHARS);
  const truncated = inputChars > JD_CHARS;
  return {
    inputChars,
    analyzedChars,
    truncated,
    truncatedAt: truncated ? JD_CHARS : null,
    ...(truncated
      ? {
          notice:
            `Only the first ${JD_CHARS} characters were analyzed. ` +
            "Shorten the JD if the missing tail contains critical requirements."
        }
      : {})
  };
}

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

export function strList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, MAX_ITEMS);
}

export function clampScore(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, Math.round(n)));
}

export function suggestedFactList(value: unknown): SuggestedFact[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item): SuggestedFact | null => {
      if (!item || typeof item !== "object") return null;
      const category = (item as { category?: unknown }).category;
      const factValue = (item as { value?: unknown }).value;
      if (typeof category !== "string" || !isProfileFactCategory(category)) return null;
      if (typeof factValue !== "string" || !factValue.trim()) return null;
      return { category, value: factValue.trim().slice(0, 200) };
    })
    .filter((item): item is SuggestedFact => item !== null)
    .slice(0, MAX_ITEMS);
}

export async function analyzeJobDescription(userId: string, input: JdAnalysisInput): Promise<JdAnalysis> {
  const inputMetadata = jdAnalysisInputMetadata(input.jobDescription);
  const analyzedJobDescription = input.jobDescription.slice(0, inputMetadata.analyzedChars);

  // Compact profile context (active facts) — resume_review shaping; never the chat history.
  const { contextText } = await buildUnifiedMemoryContext(userId, "resume_review", {
    query: `${input.roleTarget ?? ""} ${input.jobDescription}`.trim().slice(0, 600)
  });

  const reply = await withFairAiSlot(userId, () =>
    aiChatJson(
      [
        {
          role: "system",
          content:
            "You analyze a job description for a specific candidate. Return ONLY minified JSON " +
            '{"matchScore":integer 0-100,"matchReason":string,"mustHaves":string[],"niceToHaves":string[],' +
            '"gaps":string[],"resumeBullets":string[],"coverLetterAngle":string,' +
            '"suggestedFacts":[{"category":string,"value":string}]}. ' +
            "Use the candidate's durable profile (userProfile) to judge fit, gaps, and tailoring. " +
            "mustHaves/niceToHaves = the JD's requirements. gaps = where the candidate likely falls short. " +
            "resumeBullets = tailored bullet suggestions grounded in the profile (do NOT invent experience). " +
            "suggestedFacts = durable profile facts worth saving that this JD reveals about the candidate's " +
            "target; each category MUST be one of: role_target, skill, industry, location_preference, " +
            "work_preference, strength, constraint, deal_breaker, job_search_preference. " +
            "Keep each array concise (max 8 items)."
        },
        {
          role: "user",
          content: JSON.stringify({
            roleTarget: input.roleTarget || undefined,
            company: input.company || undefined,
            userProfile: contextText || undefined,
            jobDescription: analyzedJobDescription
          })
        }
      ],
      undefined,
      input.localBackend
    )
  );

  const parsed = safeJson<Partial<JdAnalysis>>(reply) ?? {};
  return {
    matchScore: clampScore(parsed.matchScore),
    matchReason: typeof parsed.matchReason === "string" ? parsed.matchReason.trim().slice(0, 600) : "",
    mustHaves: strList(parsed.mustHaves),
    niceToHaves: strList(parsed.niceToHaves),
    gaps: strList(parsed.gaps),
    resumeBullets: strList(parsed.resumeBullets),
    coverLetterAngle:
      typeof parsed.coverLetterAngle === "string" ? parsed.coverLetterAngle.trim().slice(0, 800) : "",
    suggestedFacts: suggestedFactList(parsed.suggestedFacts),
    ...inputMetadata
  };
}
