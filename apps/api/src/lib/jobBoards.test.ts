import { describe, expect, it } from "vitest";
import { buildCompanySearchUrls } from "./jobBoards.js";

describe("buildCompanySearchUrls", () => {
  it("returns LinkedIn and Indeed search URLs for a company", () => {
    const urls = buildCompanySearchUrls("Acme Inc");
    expect(urls).toHaveLength(2);
    expect(urls[0]).toContain("linkedin.com/jobs/search");
    expect(urls[1]).toContain("indeed.com/jobs");
    expect(urls[0]).toContain(encodeURIComponent("Acme Inc"));
  });

  it("returns nothing for a blank name", () => {
    expect(buildCompanySearchUrls("   ")).toEqual([]);
  });
});
