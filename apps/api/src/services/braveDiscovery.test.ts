import { describe, expect, it } from "vitest";
import { isCrawlableJobUrl } from "./braveDiscovery.js";

describe("isCrawlableJobUrl", () => {
  it("accepts ATS hosts", () => {
    expect(isCrawlableJobUrl("https://boards.greenhouse.io/acme/jobs/123")).toBe(true);
    expect(isCrawlableJobUrl("https://jobs.lever.co/acme/abc")).toBe(true);
    expect(isCrawlableJobUrl("https://acme.ashbyhq.com/role")).toBe(true);
  });

  it("accepts company /careers or /jobs paths", () => {
    expect(isCrawlableJobUrl("https://www.acme.com/careers/engineer")).toBe(true);
    expect(isCrawlableJobUrl("https://acme.io/jobs")).toBe(true);
  });

  it("rejects gated aggregators and junk", () => {
    expect(isCrawlableJobUrl("https://www.linkedin.com/jobs/view/123")).toBe(false);
    expect(isCrawlableJobUrl("https://www.indeed.com/viewjob?jk=1")).toBe(false);
    expect(isCrawlableJobUrl("https://en.wikipedia.org/wiki/Engineer")).toBe(false);
    expect(isCrawlableJobUrl("https://acme.com/about")).toBe(false);
  });

  it("rejects non-http schemes and garbage", () => {
    expect(isCrawlableJobUrl("ftp://acme.com/jobs")).toBe(false);
    expect(isCrawlableJobUrl("not a url")).toBe(false);
  });
});
