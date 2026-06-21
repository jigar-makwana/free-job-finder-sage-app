export type OpportunityPayload = {
  company: string;
  title: string;
  status: string;
  priority?: string;
  jobUrl?: string;
  location?: string;
  nextAction?: string;
  nextActionDue?: string;
  decisionNotes?: string;
  responseDate?: string;
};

export type AiScope = "dashboard" | "conversation";
export type AiRole = "user" | "assistant";
export type SourceType = "career_page" | "job_board";
export type CrawlTrigger = "manual" | "scheduled";
export type CrawlStatus = "success" | "partial" | "failed" | "skipped";

export type CrawledJob = {
  sourceUrl: string;
  sourceType: SourceType;
  title: string;
  url: string;
  company?: string;
  location?: string;
  provider?: string;
  // Optional pre-fetched body (e.g. SerpApi Google Jobs returns a rich description)
  // so AI review can skip fetching a possibly-gated apply URL.
  description?: string;
};
