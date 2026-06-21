import { describe, expect, it } from "vitest";
import {
  buildJobBoardSearches,
  deriveSourcesFromProfiles,
  jobMatchesProfiles,
  scoreRoleMatch,
  type RoleProfile
} from "./roleProfiles.js";

const profile: RoleProfile = {
  id: "profile_1",
  userId: "user_1",
  profileName: "Default",
  targetRole: "Platform Engineer",
  targetLocation: "Boston",
  preferredStates: [],
  keywords: ["kubernetes", "reliability"],
  careerPages: [],
  jobBoards: ["linkedin"],
  jobBoardCredentials: {},
  updatedAt: new Date()
};

describe("scoreRoleMatch", () => {
  it("rewards a direct role match", () => {
    expect(scoreRoleMatch("Platform Engineer", "Platform Engineer", [])).toBeGreaterThanOrEqual(6);
  });

  it("rewards keyword hits", () => {
    const score = scoreRoleMatch("Senior Kubernetes Engineer", "Platform Engineer", ["kubernetes"]);
    expect(score).toBeGreaterThan(0);
  });

  it("returns 0 for unrelated titles", () => {
    expect(scoreRoleMatch("Marketing Coordinator", "Platform Engineer", ["kubernetes"])).toBe(0);
  });
});

describe("buildJobBoardSearches", () => {
  it("builds an encoded LinkedIn search for the selected board", () => {
    const searches = buildJobBoardSearches(profile);
    expect(searches).toHaveLength(1);
    expect(searches[0].label).toBe("LinkedIn Jobs");
    expect(searches[0].url).toContain("keywords=Platform%20Engineer%20kubernetes%20reliability");
    expect(searches[0].url).toContain("location=Boston");
  });

  it("defaults to LinkedIn only when none are selected (Indeed/Glassdoor excluded — they block automation)", () => {
    const searches = buildJobBoardSearches({ ...profile, jobBoards: [] });
    expect(searches.map((s) => s.label)).toEqual(["LinkedIn Jobs"]);
  });

  it("never builds Indeed/Glassdoor searches even when explicitly selected", () => {
    const searches = buildJobBoardSearches({ ...profile, jobBoards: ["linkedin", "indeed", "glassdoor"] });
    expect(searches.map((s) => s.label)).toEqual(["LinkedIn Jobs"]);
  });
});

describe("deriveSourcesFromProfiles", () => {
  it("seeds only the LinkedIn board search for a profile with no explicit boards (autopilot)", () => {
    const derived = deriveSourcesFromProfiles([{ ...profile, jobBoards: [], careerPages: [] }]);
    const boardSources = derived.filter((s) => s.sourceType === "job_board");
    expect(boardSources).toHaveLength(1);
    expect(boardSources.some((s) => s.url.includes("linkedin.com"))).toBe(true);
    expect(boardSources.some((s) => s.url.includes("indeed.com"))).toBe(false);
    expect(boardSources.some((s) => s.url.includes("glassdoor.com"))).toBe(false);
  });
});

describe("jobMatchesProfiles", () => {
  it("keeps jobs matching the target role or keywords", () => {
    expect(jobMatchesProfiles({ title: "Senior Kubernetes Engineer" }, [profile])).toBe(true);
  });

  it("filters unrelated crawler results", () => {
    expect(jobMatchesProfiles({ title: "Sales Development Representative" }, [profile])).toBe(false);
  });
});
