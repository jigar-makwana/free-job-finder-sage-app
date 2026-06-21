import { badRequest } from "../lib/httpError.js";
import { sourceUrlsForUser } from "./jobSources.js";
import {
  buildJobBoardSearches,
  getLatestProfile,
  getProfileById,
  scoreRoleMatch
} from "./roleProfiles.js";
import { extractRolesFromCareerPage } from "./crawler.js";

export type RoleMatch = {
  title: string;
  url: string;
  sourcePage: string;
  location?: string;
  score: number;
};

/** Scrape career pages + board searches for a profile and rank role matches. */
export async function runRoleSearch(
  userId: string,
  options: { profileId?: string; maxPages?: number }
): Promise<RoleMatch[]> {
  const profile = options.profileId
    ? await getProfileById(userId, options.profileId)
    : await getLatestProfile(userId);
  if (!profile) {
    throw badRequest("Create role search profile first");
  }

  const maxPages = options.maxPages ?? 6;
  const sourceUrls = await sourceUrlsForUser(userId, maxPages);
  const urls = Array.from(new Set([...profile.careerPages, ...sourceUrls])).slice(0, maxPages);
  const jobBoardSearches = buildJobBoardSearches(profile);

  if (urls.length === 0 && jobBoardSearches.length === 0) {
    throw badRequest("Add a career page URL or select job boards");
  }

  const matches: RoleMatch[] = [];
  for (const pageUrl of urls) {
    try {
      const roles = await extractRolesFromCareerPage(pageUrl);
      for (const role of roles) {
        const score = scoreRoleMatch(
          role.title,
          profile.targetRole,
          profile.keywords,
          profile.targetLocation,
          role.location
        );
        if (score > 0) {
          matches.push({ title: role.title, url: role.url, sourcePage: pageUrl, location: role.location, score });
        }
      }
    } catch {
      continue;
    }
  }

  // Fall back to direct board-search links when nothing was scraped.
  if (matches.length === 0 && jobBoardSearches.length > 0) {
    for (const board of jobBoardSearches) {
      matches.push({
        title: `Search ${board.label} for ${profile.targetRole}`,
        url: board.url,
        sourcePage: board.label,
        score: 1
      });
    }
  }

  matches.sort((a, b) => b.score - a.score);
  return matches.slice(0, 80);
}
