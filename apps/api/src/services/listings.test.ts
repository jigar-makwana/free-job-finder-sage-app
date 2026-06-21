import { describe, expect, it } from "vitest";
import { normalizeListingUrl, stableListingHash } from "./listings.js";

describe("normalizeListingUrl", () => {
  it("canonicalizes volatile LinkedIn job URLs before hashing", () => {
    const first = normalizeListingUrl(
      "https://www.linkedin.com/jobs/view/devops-engineer-at-example-4422691702?position=1&pageNum=0&refId=abc&trackingId=def"
    );
    const second = normalizeListingUrl(
      "https://www.linkedin.com/jobs/view/devops-engineer-at-example-4422691702?position=9&pageNum=3&refId=changed&trackingId=changed"
    );

    expect(first).toBe("https://www.linkedin.com/jobs/view/4422691702");
    expect(second).toBe(first);
    expect(stableListingHash("linkedin:search", "DevOps Engineer", first)).toBe(
      stableListingHash("linkedin:search", "DevOps Engineer", second)
    );
  });

  it("keeps Indeed job keys while dropping noisy search params", () => {
    expect(normalizeListingUrl("https://www.indeed.com/viewjob?jk=abc123&utm_source=x&from=vj")).toBe(
      "https://www.indeed.com/viewjob?jk=abc123"
    );
  });
});
