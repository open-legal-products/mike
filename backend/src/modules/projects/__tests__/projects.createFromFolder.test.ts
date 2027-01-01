import { beforeEach, describe, expect, it, vi } from "vitest";
import { scriptedDb } from "../../../__tests__/helpers/scriptedDb";

const mocks = vi.hoisted(() => ({ deleteProjectsByIds: vi.fn(), recordAudit: vi.fn() }));
vi.mock("../projects.lifecycle", async (original) => ({
  ...(await original<typeof import("../projects.lifecycle")>()),
  deleteProjectsByIds: mocks.deleteProjectsByIds,
}));
vi.mock("../../../lib/audit", async (original) => ({
  ...(await original<typeof import("../../../lib/audit")>()),
  recordAudit: mocks.recordAudit,
}));
import { createProject } from "../projects.service";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.deleteProjectsByIds.mockResolvedValue(1);
  mocks.recordAudit.mockResolvedValue(undefined);
});

const asked = { userId: "u1", name: "Acme", memory_enabled: true, localFolder: "/Users/sam/Matters/Acme" };
const made = { rpc: "create_project_with_memory", data: { id: "p1", name: "Acme" } };

// Desktop: a project made from a folder the person already has.
describe("a project made from a folder", () => {
  it("is recorded at that folder, as one the person already had", async () => {
    const fake = scriptedDb([made, { table: "projects", op: "update" }]);

    const result = await createProject(fake.db, asked);

    expect(result).toMatchObject({
      ok: true,
      project: { id: "p1", local_folder: asked.localFolder, local_folder_kind: "existing" },
    });
    expect(fake.calls[1].payload).toEqual({ local_folder: asked.localFolder, local_folder_kind: "existing" });
    expect(mocks.deleteProjectsByIds).not.toHaveBeenCalled();
    fake.done();
  });

  // Left behind, it would be given a folder of Mike's own in place of the
  // one chosen, and asking again would make a second project.
  it("is taken back when its folder could not be recorded", async () => {
    const away = { message: "the database is away" };
    const fake = scriptedDb([made, { table: "projects", op: "update", error: away }]);

    const result = await createProject(fake.db, asked);

    expect(result).toEqual({ ok: false, kind: "db_error", error: away });
    expect(mocks.deleteProjectsByIds).toHaveBeenCalledWith(fake.db, ["p1"]);
    expect(mocks.recordAudit).not.toHaveBeenCalled();
    fake.done();
  });

  it("answers with the same failure when it cannot be taken back either", async () => {
    mocks.deleteProjectsByIds.mockRejectedValue(new Error("still away"));
    const away = { message: "the database is away" };
    const fake = scriptedDb([made, { table: "projects", op: "update", error: away }]);

    expect(await createProject(fake.db, asked)).toEqual({ ok: false, kind: "db_error", error: away });
    fake.done();
  });
});
