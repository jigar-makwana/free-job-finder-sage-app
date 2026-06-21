import { z } from "zod";
import {
  PROFILE_FACT_ACTORS,
  PROFILE_FACT_CATEGORIES,
  PROFILE_FACT_SOURCE_TYPES,
  PROFILE_FACT_STATUSES
} from "./lib/profileFactTypes.js";
import { US_STATE_NAMES } from "./lib/location.js";

const credentialSchema = z
  .object({
    username: z.string().optional(),
    password: z.string().optional()
  })
  .optional();

export const signupSchema = z.object({
  displayName: z.string().min(2).max(80),
  passcode: z.string().min(8).max(128)
});

// Login keeps a looser minimum so pre-existing short passcodes still work.
export const loginSchema = z.object({
  displayName: z.string().min(2).max(80),
  passcode: z.string().min(1).max(128)
});

// A TOTP (6 digits) or a recovery code (e.g. "abcde-fghij"). Kept permissive in
// length; format is validated where it is consumed.
export const mfaCodeSchema = z.object({
  code: z.string().min(6).max(40)
});

export const mfaVerifySchema = z.object({
  mfaToken: z.string().min(10),
  code: z.string().min(6).max(40)
});

export const opportunitySchema = z.object({
  company: z.string().min(1),
  title: z.string().min(1),
  status: z.string().min(1),
  priority: z.string().optional(),
  jobUrl: z.string().optional(),
  location: z.string().optional(),
  nextAction: z.string().optional(),
  nextActionDue: z.string().optional(),
  decisionNotes: z.string().optional(),
  responseDate: z.string().optional()
});

export const updateOpportunitySchema = opportunitySchema.partial();

export const importJsonSchema = z.object({
  opportunities: z.array(opportunitySchema).optional(),
  companies: z.array(z.object({ name: z.string().min(1) })).optional()
});

export const importCsvSchema = z.object({ csv: z.string().min(1) });

export const aiScopeSchema = z.enum(["dashboard", "conversation"]);
export const localAiBackendSchema = z.enum(["ollama", "llama_cpp"]);

export const aiChatSchema = z.object({
  message: z.string().min(1).max(8000),
  scope: aiScopeSchema.default("conversation"),
  includeRecentOpportunities: z.boolean().optional(),
  // When set, route this message to the user's saved cloud connection
  // (non-sensitive content only). Omit to use the local-first router default.
  connectionId: z.string().min(1).optional(),
  // Optional explicit local edge backend. Omit to use the configured default.
  localBackend: localAiBackendSchema.optional(),
  // Opt-in "deeper reasoning" (local Gemma chain-of-thought). Off by default; slower.
  reasoning: z.boolean().optional()
});

export const aiConnectionProviderSchema = z.enum([
  "openai",
  "anthropic",
  "gemini",
  "openrouter",
  "custom"
]);

export const aiConnectionCreateSchema = z
  .object({
    provider: aiConnectionProviderSchema,
    label: z.string().max(120).optional(),
    baseUrl: z.string().url().optional(),
    model: z.string().min(1).max(200),
    apiKey: z.string().min(1).max(400),
    isDefault: z.boolean().optional()
  })
  .refine((value) => value.provider !== "custom" || Boolean(value.baseUrl), {
    message: "A base URL is required for a custom provider",
    path: ["baseUrl"]
  });

export const aiConnectionUpdateSchema = z.object({
  label: z.string().max(120).optional(),
  baseUrl: z.string().url().optional(),
  model: z.string().min(1).max(200).optional(),
  // Only re-encrypted when present; omit to keep the existing key.
  apiKey: z.string().min(1).max(400).optional(),
  isDefault: z.boolean().optional()
});

export const memoryTypeSchema = z.enum(["semantic", "episodic", "working"]);

export const memorySaveSchema = z.object({
  type: memoryTypeSchema.default("semantic"),
  content: z.string().min(1).max(4000),
  metadata: z.record(z.unknown()).optional(),
  source: z.string().optional(),
  confidence: z.number().min(0).max(1).optional()
});

export const memorySearchSchema = z.object({
  query: z.string().min(1).max(4000),
  topK: z.number().int().min(1).max(50).optional()
});

export const profileFactCategorySchema = z.enum(PROFILE_FACT_CATEGORIES);
export const profileFactStatusSchema = z.enum(PROFILE_FACT_STATUSES);
export const profileFactActorSchema = z.enum(PROFILE_FACT_ACTORS);
export const profileFactSourceTypeSchema = z.enum(PROFILE_FACT_SOURCE_TYPES);

const profileFactValueSchema = z.union([
  z.string().min(1).max(4000),
  z.number(),
  z.boolean(),
  z.null(),
  z.array(z.unknown()).max(100),
  z.record(z.unknown())
]);

export const profileFactSourceSchema = z.object({
  sourceType: profileFactSourceTypeSchema,
  sourceId: z.string().max(200).optional(),
  sourceLabel: z.string().max(200).optional(),
  evidenceExcerpt: z.string().max(1000).optional()
});

export const profileFactCreateSchema = z.object({
  category: profileFactCategorySchema,
  factKey: z.string().max(120).optional(),
  value: profileFactValueSchema,
  status: profileFactStatusSchema.optional(),
  confidence: z.number().min(0).max(1).optional(),
  priority: z.number().int().min(-100).max(100).optional(),
  expiresAt: z.string().datetime().optional().nullable(),
  sources: z.array(profileFactSourceSchema).max(20).optional()
});

export const profileFactStatusUpdateSchema = z.object({
  status: profileFactStatusSchema,
  note: z.string().max(1000).optional()
});

export const aiFileIngestSchema = z.object({
  fileName: z.string().min(1),
  content: z.string().min(1),
  scope: aiScopeSchema.default("dashboard"),
  localBackend: localAiBackendSchema.optional()
});

export const resumeReviewSchema = z.object({
  roleTarget: z.string().min(1),
  resumeText: z.string().optional(),
  baseResumeId: z.string().min(1).optional(),
  jobDescription: z.string().optional(),
  company: z.string().optional(),
  localBackend: localAiBackendSchema.optional()
});

export const jdAnalysisSchema = z.object({
  jobDescription: z.string().min(1).max(20000),
  roleTarget: z.string().max(200).optional(),
  company: z.string().max(200).optional(),
  localBackend: localAiBackendSchema.optional()
});

export const profileRewriteSchema = z.object({
  instruction: z.string().min(1).max(2000),
  localBackend: localAiBackendSchema.optional()
});

export const resumeExtractSchema = z.object({
  fileName: z.string().min(1),
  // Base64 of the raw file bytes; the server extracts plain text per file type.
  fileBase64: z.string().min(1)
});

export const resumeBaseUploadSchema = z.object({
  label: z.string().max(120).optional(),
  fileName: z.string().min(1),
  // Base64 of the raw resume bytes; stored encrypted for later reuse.
  fileBase64: z.string().min(1)
});

export const roleSearchProfileSchema = z.object({
  profileId: z.string().optional(),
  profileName: z.string().min(1),
  targetRole: z.string().min(1),
  targetLocation: z.string().optional(),
  preferredStates: z.array(z.enum(US_STATE_NAMES)).optional(),
  keywords: z.array(z.string()).optional(),
  careerPages: z.array(z.string().url()).optional(),
  jobBoards: z.array(z.enum(["linkedin", "indeed", "glassdoor"])).optional(),
  jobBoardCredentials: z
    .object({
      linkedin: credentialSchema,
      indeed: credentialSchema,
      glassdoor: credentialSchema
    })
    .optional()
});

export const roleSearchRequestSchema = z.object({
  maxPages: z.number().int().min(1).max(20).optional(),
  profileId: z.string().optional()
});

// Per-user custom AI filtering criteria (free text, optionally extracted from an
// uploaded file). Empty string clears it. Length is hard-capped server-side too.
export const smartSearchCriteriaSchema = z.object({
  criteria: z.string().max(20000).default(""),
  enabled: z.boolean().optional(),
  sourceName: z.string().max(200).optional().nullable()
});

export const smartSearchCriteriaExtractSchema = z.object({
  fileName: z.string().min(1),
  // Base64 of the raw file bytes; the server extracts text per file type.
  fileBase64: z.string().min(1)
});

export const jobSourceSchema = z.object({
  url: z.string().min(1),
  sourceType: z.enum(["career_page", "job_board"]).default("career_page"),
  label: z.string().optional()
});

export const jobSourceImportSchema = z.object({
  fileName: z.string().min(1),
  // Base64 of the raw file bytes; the server extracts text per file type.
  fileBase64: z.string().min(1),
  sourceType: z.enum(["career_page", "job_board"]).optional()
});

export const careerBatchSchema = z.object({
  fileName: z.string().min(1),
  fileBase64: z.string().min(1),
  // Omit for local gemma; provide a saved cloud connection id to route to it.
  connectionId: z.string().min(1).optional(),
  localBackend: localAiBackendSchema.optional()
});

export const jobSourceUpdateSchema = z
  .object({
    label: z.string().max(200).optional(),
    sourceType: z.enum(["career_page", "job_board"]).optional(),
    enabled: z.boolean().optional()
  })
  .refine(
    (value) =>
      value.label !== undefined || value.sourceType !== undefined || value.enabled !== undefined,
    { message: "Provide at least one field to update" }
  );

export const crawlJobSourcesSchema = z.object({
  profileId: z.string().optional(),
  maxSources: z.number().int().min(1).max(200).optional(),
  trigger: z.enum(["manual", "scheduled"]).optional()
});

export const companyBlacklistSchema = z.object({
  companyName: z.string().min(1).max(200),
  reason: z.string().max(500).optional()
});
