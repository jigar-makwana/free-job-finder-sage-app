import { query } from "../db/pool.js";
import { generateId } from "../lib/ids.js";
import { decryptString, encryptString } from "../lib/crypto.js";
import { normalizeUsStateName } from "../lib/location.js";
import { normalizeSourceUrl } from "../lib/text.js";
import type { SourceType } from "../types.js";
import { projectRoleProfileFacts } from "./factProjection.js";

type Credential = { username?: string; password?: string };
type Credentials = { linkedin?: Credential; indeed?: Credential; glassdoor?: Credential };

export type RoleProfile = {
  id: string;
  userId: string;
  profileName: string;
  targetRole: string;
  targetLocation: string;
  keywords: string[];
  preferredStates: string[];
  careerPages: string[];
  jobBoards: string[];
  jobBoardCredentials: Credentials;
  updatedAt: Date;
};

type ProfileRow = {
  id: string;
  user_id: string;
  profile_name: string;
  target_role: string;
  target_location: string | null;
  keywords: string[];
  preferred_states: string[] | null;
  career_pages: string[];
  job_boards: string[];
  job_board_credentials: Credentials;
  updated_at: Date;
};

function rowToProfile(row: ProfileRow): RoleProfile {
  return {
    id: row.id,
    userId: row.user_id,
    profileName: row.profile_name || "Default",
    targetRole: row.target_role,
    targetLocation: row.target_location ?? "",
    keywords: row.keywords ?? [],
    preferredStates: row.preferred_states ?? [],
    careerPages: row.career_pages ?? [],
    jobBoards: row.job_boards ?? [],
    jobBoardCredentials: row.job_board_credentials ?? {},
    updatedAt: row.updated_at
  };
}

/** Public credential view: decrypted usernames, never the password itself. */
export function serializeJobBoardCredentials(credentials: Credentials = {}) {
  const serialize = (credential?: Credential) => ({
    username: decryptString(credential?.username),
    password: "",
    hasPassword: Boolean(credential?.password)
  });
  return {
    linkedin: serialize(credentials.linkedin),
    indeed: serialize(credentials.indeed),
    glassdoor: serialize(credentials.glassdoor)
  };
}

function toApiProfile(profile: RoleProfile) {
  return {
    id: profile.id,
    profileName: profile.profileName,
    targetRole: profile.targetRole,
    targetLocation: profile.targetLocation,
    preferredStates: profile.preferredStates,
    keywords: profile.keywords,
    careerPages: profile.careerPages,
    jobBoards: profile.jobBoards,
    jobBoardCredentials: serializeJobBoardCredentials(profile.jobBoardCredentials),
    updatedAt: profile.updatedAt
  };
}

export async function getLatestProfile(userId: string): Promise<RoleProfile | null> {
  const result = await query<ProfileRow>(
    "SELECT * FROM role_profiles WHERE user_id = $1 ORDER BY updated_at DESC LIMIT 1",
    [userId]
  );
  return result.rows[0] ? rowToProfile(result.rows[0]) : null;
}

export async function getProfileById(userId: string, id: string): Promise<RoleProfile | null> {
  const result = await query<ProfileRow>(
    "SELECT * FROM role_profiles WHERE user_id = $1 AND id = $2 LIMIT 1",
    [userId, id]
  );
  return result.rows[0] ? rowToProfile(result.rows[0]) : null;
}

export async function getLatestProfileApi(userId: string) {
  const profile = await getLatestProfile(userId);
  return profile ? toApiProfile(profile) : null;
}

export async function getProfileByIdApi(userId: string, id: string) {
  const profile = await getProfileById(userId, id);
  return profile ? toApiProfile(profile) : null;
}

export async function listProfilesApi(userId: string) {
  const result = await query<ProfileRow>(
    "SELECT id, profile_name, target_role, updated_at FROM role_profiles WHERE user_id = $1 ORDER BY updated_at DESC LIMIT 50",
    [userId]
  );
  return result.rows.map((row) => ({
    id: row.id,
    profileName: row.profile_name || "Default",
    targetRole: row.target_role,
    updatedAt: row.updated_at
  }));
}

export async function deleteProfile(userId: string, id: string): Promise<number> {
  const result = await query("DELETE FROM role_profiles WHERE user_id = $1 AND id = $2", [userId, id]);
  return result.rowCount ?? 0;
}

export async function listAllProfiles(): Promise<RoleProfile[]> {
  const result = await query<ProfileRow>(
    "SELECT * FROM role_profiles ORDER BY updated_at DESC LIMIT 200"
  );
  return result.rows.map(rowToProfile);
}

export async function listProfiles(userId: string): Promise<RoleProfile[]> {
  const result = await query<ProfileRow>(
    "SELECT * FROM role_profiles WHERE user_id = $1 ORDER BY updated_at DESC LIMIT 50",
    [userId]
  );
  return result.rows.map(rowToProfile);
}

export type SaveProfileInput = {
  profileId?: string;
  profileName: string;
  targetRole: string;
  targetLocation?: string;
  preferredStates?: string[];
  keywords?: string[];
  careerPages?: string[];
  jobBoards?: ("linkedin" | "indeed" | "glassdoor")[];
  jobBoardCredentials?: Credentials;
};

export async function saveProfile(userId: string, input: SaveProfileInput): Promise<RoleProfile> {
  const existing = input.profileId
    ? await getProfileById(userId, input.profileId)
    : await getProfileByName(userId, input.profileName);

  // Encrypt incoming credentials; preserve a stored password when none is sent.
  const mergeCredential = (incoming?: Credential, current?: Credential): Credential | undefined => {
    if (!incoming) return current;
    const username = encryptString((incoming.username || "").trim());
    const passwordInput = (incoming.password || "").trim();
    const password = passwordInput ? encryptString(passwordInput) : current?.password || "";
    if (!username && !password) return undefined;
    return { username, password };
  };

  const credentials: Credentials = {
    linkedin: mergeCredential(
      input.jobBoardCredentials?.linkedin,
      existing?.jobBoardCredentials?.linkedin
    ),
    indeed: mergeCredential(input.jobBoardCredentials?.indeed, existing?.jobBoardCredentials?.indeed),
    glassdoor: mergeCredential(
      input.jobBoardCredentials?.glassdoor,
      existing?.jobBoardCredentials?.glassdoor
    )
  };

  const values = {
    profileName: input.profileName,
    targetRole: input.targetRole,
    targetLocation: input.targetLocation || "",
    preferredStates: Array.from(
      new Set((input.preferredStates || []).map(normalizeUsStateName).filter(Boolean))
    ),
    keywords: (input.keywords || []).filter((k) => k.trim().length > 0),
    careerPages: (input.careerPages || []).filter((k) => k.trim().length > 0),
    jobBoards: Array.from(new Set((input.jobBoards || []).filter((k) => k.trim().length > 0))),
    credentials
  };

  let savedId: string;
  if (existing) {
    await query(
      `UPDATE role_profiles SET
         profile_name = $1, target_role = $2, target_location = $3, preferred_states = $4::jsonb,
         keywords = $5::jsonb, career_pages = $6::jsonb, job_boards = $7::jsonb, job_board_credentials = $8::jsonb,
         updated_at = NOW()
       WHERE id = $9 AND user_id = $10`,
      [
        values.profileName,
        values.targetRole,
        values.targetLocation,
        JSON.stringify(values.preferredStates),
        JSON.stringify(values.keywords),
        JSON.stringify(values.careerPages),
        JSON.stringify(values.jobBoards),
        JSON.stringify(values.credentials),
        existing.id,
        userId
      ]
    );
    savedId = existing.id;
  } else {
    savedId = generateId("profile");
    await query(
      `INSERT INTO role_profiles (
         id, user_id, profile_name, target_role, target_location, preferred_states, keywords,
         career_pages, job_boards, job_board_credentials
       ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8::jsonb, $9::jsonb, $10::jsonb)`,
      [
        savedId,
        userId,
        values.profileName,
        values.targetRole,
        values.targetLocation,
        JSON.stringify(values.preferredStates),
        JSON.stringify(values.keywords),
        JSON.stringify(values.careerPages),
        JSON.stringify(values.jobBoards),
        JSON.stringify(values.credentials)
      ]
    );
  }

  const saved = (await getProfileById(userId, savedId)) as RoleProfile;
  // Project the role profile into structured active facts (best-effort; never
  // blocks the save). Credentials are intentionally excluded from projection.
  try {
    await projectRoleProfileFacts(userId, saved);
  } catch {
    /* projection failure never blocks profile save */
  }
  return saved;
}

async function getProfileByName(userId: string, profileName: string): Promise<RoleProfile | null> {
  const result = await query<ProfileRow>(
    "SELECT * FROM role_profiles WHERE user_id = $1 AND profile_name = $2 LIMIT 1",
    [userId, profileName]
  );
  return result.rows[0] ? rowToProfile(result.rows[0]) : null;
}

/** The boards every saved profile searches by default (profile-only autopilot). */
// Only boards we can actually search. Indeed and Glassdoor are intentionally
// excluded: they block automated search (403 / anti-bot pages) and their terms
// prohibit it, so crawling them only wastes cycles. See the Job Finder page note.
export const DEFAULT_JOB_BOARDS = ["linkedin"] as const;

/** Build job-board search URLs for a profile (supported boards only). */
export function buildJobBoardSearches(profile: RoleProfile): Array<{ label: string; url: string }> {
  const keywordTail = profile.keywords.filter((k) => k.trim().length > 0).join(" ");
  const query = encodeURIComponent(`${profile.targetRole.trim()} ${keywordTail}`.trim());
  const location = encodeURIComponent((profile.targetLocation || "").trim());
  const selected = profile.jobBoards.filter((b) => b.trim().length > 0);
  const boards = selected.length > 0 ? selected : [...DEFAULT_JOB_BOARDS];

  // Indeed/Glassdoor have no builder, so even a profile that still has them saved
  // produces no search URLs for them (they're filtered out below).
  const builders: Record<string, { label: string; url: string }> = {
    linkedin: {
      label: "LinkedIn Jobs",
      url: `https://www.linkedin.com/jobs/search/?keywords=${query}&location=${location}`
    }
  };

  return boards.map((board) => builders[board]).filter(Boolean);
}

/** Derive crawlable sources (career pages + board searches) from profiles. */
export function deriveSourcesFromProfiles(profiles: RoleProfile[]) {
  const seen = new Set<string>();
  const derived: Array<{ url: string; sourceType: SourceType; label: string; userId: string }> = [];

  for (const profile of profiles) {
    for (const page of profile.careerPages) {
      const normalized = normalizeSourceUrl(page);
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      derived.push({
        url: normalized,
        sourceType: "career_page",
        label: `${profile.profileName || "Profile"} career page`,
        userId: profile.userId
      });
    }
    for (const search of buildJobBoardSearches(profile)) {
      const normalized = normalizeSourceUrl(search.url);
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      derived.push({
        url: normalized,
        sourceType: "job_board",
        label: `${search.label} search for ${profile.targetRole}`,
        userId: profile.userId
      });
    }
  }

  return derived;
}

/** Score a job title against a profile's target role + keywords. */
export function scoreRoleMatch(
  title: string,
  targetRole: string,
  keywords: string[],
  location?: string,
  roleLocation?: string
): number {
  let score = 0;
  const loweredTitle = title.toLowerCase();
  const loweredTarget = targetRole.toLowerCase();

  if (loweredTitle.includes(loweredTarget) || loweredTarget.includes(loweredTitle)) {
    score += 6;
  }
  for (const keyword of keywords) {
    if (keyword && loweredTitle.includes(keyword.toLowerCase())) {
      score += 2;
    }
  }
  if (location && (roleLocation || "").toLowerCase().includes(location.toLowerCase())) {
    score += 1;
  }
  return score;
}

export function scoreJobAgainstProfiles(
  job: { title: string; location?: string | null },
  profiles: RoleProfile[]
): number {
  return Math.max(
    0,
    ...profiles.map((profile) =>
      scoreRoleMatch(
        job.title,
        profile.targetRole,
        profile.keywords,
        profile.targetLocation,
        job.location || undefined
      )
    )
  );
}

export function jobMatchesProfiles(
  job: { title: string; location?: string | null },
  profiles: RoleProfile[]
): boolean {
  return scoreJobAgainstProfiles(job, profiles) > 0;
}
