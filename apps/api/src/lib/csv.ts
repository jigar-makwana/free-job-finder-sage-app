import type { OpportunityPayload } from "../types.js";

/** Map a parsed CSV row (tolerant of common header variants) to a payload. */
export function csvRecordToOpportunity(record: Record<string, string>): OpportunityPayload {
  const read = (keys: string[]) => {
    for (const key of keys) {
      const value = record[key];
      if (typeof value === "string" && value.trim().length > 0) {
        return value.trim();
      }
    }
    return "";
  };

  return {
    company: read(["company", "Company", "companyName", "Company Name"]),
    title: read(["title", "Title", "role", "Role"]),
    status: read(["status", "Status"]) || "Saved",
    priority: read(["priority", "Priority"]) || "Medium",
    jobUrl: read(["jobUrl", "Job URL", "URL"]),
    location: read(["location", "Location"]),
    nextAction: read(["nextAction", "Next Action"]),
    nextActionDue: read(["nextActionDue", "Next Action Due"]),
    decisionNotes: read(["decisionNotes", "Decision Notes"]),
    responseDate: read(["responseDate", "Response Date"])
  };
}

/**
 * Serialize rows to CSV given an ordered column list, quoting every field.
 *
 * Guards against CSV/formula injection: a spreadsheet (Excel, Sheets, LibreOffice)
 * evaluates a cell whose text starts with `=`, `+`, `-`, `@`, or a leading
 * tab/CR — even inside quotes — so a value like `=cmd|'/c calc'!A1` would run on
 * open. We neutralize such values by prefixing a single quote so they import as
 * literal text.
 */
function sanitizeCsvField(value: unknown): string {
  const text = value == null ? "" : String(value);
  return /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
}

export function toCsv(header: string[], rows: Array<Record<string, unknown>>): string {
  const escape = (value: unknown) => `"${sanitizeCsvField(value).replaceAll('"', '""')}"`;
  const body = rows.map((row) => header.map((column) => escape(row[column])).join(","));
  return [header.join(","), ...body].join("\n");
}
