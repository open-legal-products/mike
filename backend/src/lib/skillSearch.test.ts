import { describe, expect, it } from "vitest";
import { rankSkills, tokenize, skillSummary, type SearchableSkill } from "./skillSearch";

const skills: SearchableSkill[] = [
  { id: "nda", title: "Review NDA", summary: "Review a non-disclosure agreement for one-sided confidentiality terms." },
  { id: "dpa", title: "Draft DPA", summary: "Draft a GDPR data processing agreement between controller and processor." },
  { id: "lease", title: "Review Lease", summary: "Review a commercial lease for rent review, break and repair clauses." },
  { id: "dsar", title: "Respond to DSAR", summary: "Answer a GDPR data subject access request within the statutory deadline." },
];

describe("tokenize", () => {
  it("lowercases, splits on non-letters and drops stopwords", () => {
    expect(tokenize("Please review MY lease, for the 2026 renewal")).toEqual(["review", "lease", "2026", "renewal"]);
  });

  it("keeps non-English letters", () => {
    expect(tokenize("Kündigung työsopimus")).toEqual(["kündigung", "työsopimus"]);
  });
});

describe("skillSummary", () => {
  it("drops the leading heading when it duplicates the title and collapses whitespace", () => {
    expect(skillSummary("# Review NDA\n\nCheck the\n  confidentiality terms.", "Review NDA")).toBe("Check the confidentiality terms.");
  });

  it("drops a duplicate title heading that ends with closing hashes", () => {
    expect(skillSummary("# Review NDA #\n\nCheck the confidentiality terms.", "Review NDA")).toBe(
      "Check the confidentiality terms.",
    );
  });

  it("preserves leading ## section headings that do not duplicate the title", () => {
    expect(skillSummary("## Indemnity\nCheck the provision for one-sided risk.", "Contract checks")).toBe(
      "## Indemnity Check the provision for one-sided risk.",
    );
  });

  it("preserves leading # headings that do not duplicate the title", () => {
    expect(skillSummary("# Indemnity\nCheck the provision for one-sided risk.", "Contract checks")).toBe(
      "# Indemnity Check the provision for one-sided risk.",
    );
  });

  it("caps the summary length", () => {
    expect(skillSummary(`# T\n${"word ".repeat(200)}`).length).toBeLessThanOrEqual(300);
  });
});

describe("rankSkills", () => {
  it("ranks the skill sharing a distinctive word first", () => {
    expect(rankSkills("can you look over this lease", skills)[0].id).toBe("lease");
  });

  it("prefers the skill matching more query terms", () => {
    const ids = rankSkills("GDPR data subject access request", skills).map((result) => result.id);
    expect(ids[0]).toBe("dsar");
    expect(ids).toContain("dpa");
  });

  it("returns nothing when no term matches", () => {
    expect(rankSkills("scheme of arrangement", skills)).toEqual([]);
  });

  it("returns nothing for stopwords or an empty query", () => {
    expect(rankSkills("please help me with this", skills)).toEqual([]);
    expect(rankSkills("", skills)).toEqual([]);
    expect(rankSkills("lease", [])).toEqual([]);
  });

  it("breaks ties by id and respects the limit", () => {
    const twins: SearchableSkill[] = [
      { id: "b", title: "Merger", summary: "" },
      { id: "a", title: "Merger", summary: "" },
      { id: "c", title: "Merger", summary: "" },
    ];
    expect(rankSkills("merger", twins, 2).map((result) => result.id)).toEqual(["a", "b"]);
  });

  it("matches keywords in preserved section headings", () => {
    const withSectionHeading: SearchableSkill[] = [
      {
        id: "contract-checks",
        title: "Contract checks",
        summary: skillSummary("## Indemnity\nCheck the provision for one-sided risk.", "Contract checks"),
      },
    ];
    expect(rankSkills("indemnity", withSectionHeading).map((result) => result.id)).toEqual(["contract-checks"]);
  });

  it("is deterministic", () => {
    expect(rankSkills("review agreement", skills)).toEqual(rankSkills("review agreement", skills));
  });
});
