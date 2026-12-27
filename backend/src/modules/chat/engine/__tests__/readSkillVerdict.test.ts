import { expect, it, vi } from "vitest";

const canUse = vi.hoisted(() => vi.fn(async () => "template"));
vi.mock("../../../../lib/skillWorkspace", async (original) => ({
  ...(await original<typeof import("../../../../lib/skillWorkspace")>()),
  skillUseInWorkspace: canUse,
}));
import { runToolCalls } from "../tools/toolDispatcher";
import type { SkillStore } from "../types";

it("checks read_skill access once per skill per turn", async () => {
  const store: SkillStore = new Map([["wf", { title: "Guide", skill_md: "Steps" }]]);
  const read = (id: string) => ({ id, function: { name: "read_skill", arguments: '{"skill_id":"wf"}' } });
  const db = { from: () => { throw new Error("no query expected"); } } as never;

  const first = await runToolCalls([read("a"), read("b")], new Map(), "u", db, vi.fn(), store);
  await runToolCalls([read("c")], new Map(), "u", db, vi.fn(), store);

  expect(first.skillsApplied).toHaveLength(2);
  expect(canUse).toHaveBeenCalledTimes(1);
});
