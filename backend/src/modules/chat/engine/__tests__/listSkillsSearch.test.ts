import { expect, it, vi } from "vitest";
import { runToolCalls } from "../tools/toolDispatcher";
import type { SkillStore } from "../types";

const store: SkillStore = new Map([
  ["lease", { title: "Review Lease", skill_md: "# Review Lease\n\nReview a commercial lease for rent review and break clauses.", listed: true }],
  ["nda", { title: "Review NDA", skill_md: "# Review NDA\n\nReview a non-disclosure agreement.", listed: true }],
  ["hidden", { title: "Catalog Lease", skill_md: "Lease steps", listed: false }],
]);
const db = { from: () => { throw new Error("no query expected"); } } as never;
const list = (args: string) => [{ id: "c1", function: { name: "list_skills", arguments: args } }];
const resultOf = async (args: string, nonce?: string) =>
  JSON.parse(
    (
      (
        await runToolCalls(
          list(args),
          new Map(),
          "u",
          db,
          vi.fn(),
          store,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          nonce,
        )
      ).toolResults[0] as { content: string }
    ).content,
  );

it("lists every listed skill's id and title without a query", async () => {
  expect(await resultOf("{}")).toEqual([
    { id: "lease", title: "Review Lease" },
    { id: "nda", title: "Review NDA" },
  ]);
});

it("returns keyword matches with descriptions for a query", async () => {
  expect(await resultOf('{"query":"commercial lease"}')).toEqual([
    { id: "lease", title: "Review Lease", description: "Review a commercial lease for rent review and break clauses." },
  ]);
});

it("returns an empty list when nothing matches", async () => {
  expect(await resultOf('{"query":"scheme of arrangement"}')).toEqual([]);
});

it("treats a blank query as no query", async () => {
  expect(await resultOf('{"query":"  "}')).toHaveLength(2);
});

it("spotlights title and description when a nonce is provided", async () => {
  const nonce = "test-nonce-123";
  const matches = await resultOf('{"query":"commercial lease"}', nonce);
  expect(matches).toEqual([
    {
      id: "lease",
      title: `<untrusted-content nonce="${nonce}">\nReview Lease\n</untrusted-content nonce="${nonce}">`,
      description: `<untrusted-content nonce="${nonce}">\nReview a commercial lease for rent review and break clauses.\n</untrusted-content nonce="${nonce}">`,
    },
  ]);
});
