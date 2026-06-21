import { describe, expect, it } from "vitest";
import { mapSerpJobs } from "./serpApiJobs.js";

describe("mapSerpJobs", () => {
  it("prefers the real apply URL over the share link", () => {
    const [job] = mapSerpJobs([
      {
        title: "Platform Engineer",
        company_name: "Acme",
        location: "Remote",
        description: "Build platforms.",
        apply_options: [{ link: "https://boards.greenhouse.io/acme/jobs/1" }],
        share_link: "https://www.google.com/search?q=wrapper"
      }
    ]);
    expect(job.url).toBe("https://boards.greenhouse.io/acme/jobs/1");
    expect(job.provider).toBe("serpapi");
    expect(job.sourceUrl).toBe("serpapi:google_jobs");
    expect(job.company).toBe("Acme");
    expect(job.description).toBe("Build platforms.");
  });

  it("falls back to share_link when no apply link, and drops jobs with no URL", () => {
    const mapped = mapSerpJobs([
      { title: "A", share_link: "https://x.test/a" },
      { title: "No URL" },
      { title: "B", apply_options: [{}], share_link: "https://x.test/b" }
    ]);
    expect(mapped.map((j) => j.url)).toEqual(["https://x.test/a", "https://x.test/b"]);
  });

  it("caps at 30 jobs and tolerates non-arrays", () => {
    const many = Array.from({ length: 50 }, (_, i) => ({ title: `J${i}`, share_link: `https://x.test/${i}` }));
    expect(mapSerpJobs(many)).toHaveLength(30);
    expect(mapSerpJobs(null)).toEqual([]);
    expect(mapSerpJobs(undefined)).toEqual([]);
  });
});
