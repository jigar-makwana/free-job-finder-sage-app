import { describe, expect, it } from "vitest";
import { csvRecordToOpportunity, toCsv } from "./csv.js";

describe("csvRecordToOpportunity", () => {
  it("maps common header variants and applies defaults", () => {
    const result = csvRecordToOpportunity({ Company: "Acme", Role: "Engineer" });
    expect(result.company).toBe("Acme");
    expect(result.title).toBe("Engineer");
    expect(result.status).toBe("Saved");
    expect(result.priority).toBe("Medium");
  });
});

describe("toCsv", () => {
  it("quotes fields and escapes embedded quotes", () => {
    const csv = toCsv(["a", "b"], [{ a: 'he said "hi"', b: null }]);
    expect(csv).toBe('a,b\n"he said ""hi""",""');
  });

  it("neutralizes formula-injection by prefixing risky leading characters", () => {
    const csv = toCsv(["a", "b", "c", "d"], [
      { a: "=1+1", b: "+cmd", c: "-2", d: "@SUM(A1)" }
    ]);
    expect(csv).toBe('a,b,c,d\n"\'=1+1","\'+cmd","\'-2","\'@SUM(A1)"');
  });

  it("leaves safe values unprefixed", () => {
    const csv = toCsv(["a"], [{ a: "Acme Corp" }]);
    expect(csv).toBe('a\n"Acme Corp"');
  });
});
