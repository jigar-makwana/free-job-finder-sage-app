/**
 * Build crawlable job-board search URLs for a bare company name. Used by the
 * Sources import so a file that only lists employer names still yields sources
 * the crawler can fetch. URL formats mirror
 * `services/roleProfiles.buildJobBoardSearches`.
 */
export function buildCompanySearchUrls(company: string): string[] {
  const name = company.trim();
  if (!name) return [];
  const q = encodeURIComponent(name);
  return [
    `https://www.linkedin.com/jobs/search/?keywords=${q}`,
    `https://www.indeed.com/jobs?q=${q}`
  ];
}
