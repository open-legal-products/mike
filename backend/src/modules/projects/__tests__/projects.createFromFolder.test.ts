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
import { projectFolderWithheld } from "../../local-files/localFiles.attaching";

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
    const refused = { table: "projects", op: "update", error: away } as const;
    const fake = scriptedDb([made, refused, refused]);

    const result = await createProject(fake.db, asked);

    expect(result).toEqual({ ok: false, kind: "db_error", error: away });
    expect(mocks.deleteProjectsByIds).toHaveBeenCalledWith(fake.db, ["p1"]);
    expect(mocks.recordAudit).not.toHaveBeenCalled();
    expect(projectFolderWithheld("p1")).toBe(false);
    fake.done();
  });

  it("is given its folder at the second try when the first did not go through", async () => {
    const fake = scriptedDb([
      made,
      { table: "projects", op: "update", error: { message: "a moment's trouble" } },
      { table: "projects", op: "update" },
    ]);

    expect(await createProject(fake.db, asked)).toMatchObject({
      ok: true,
      project: { id: "p1", local_folder: asked.localFolder, local_folder_kind: "existing" },
    });
    expect(mocks.deleteProjectsByIds).not.toHaveBeenCalled();
    fake.done();
  });

  // Neither given its folder nor taken back: it is there, and asking again
  // must not leave two. Mike makes no folder for it meanwhile, and it is
  // taken back before the next project is made.
  it("is taken back before the next project is made when it could not be at the time", async () => {
    mocks.deleteProjectsByIds.mockRejectedValue(new Error("still away"));
    const away = { message: "the database is away" };
    const refused = { table: "projects", op: "update", error: away } as const;
    const first = scriptedDb([made, refused, refused]);

    expect(await createProject(first.db, asked)).toEqual({ ok: false, kind: "db_error", error: away });
    first.done();
    expect(projectFolderWithheld("p1")).toBe(true);

    // Asked again while it still cannot be taken back: nothing is made.
    const second = scriptedDb([]);
    expect(await createProject(second.db, asked)).toMatchObject({ ok: false, kind: "db_error" });
    second.done();
    expect(mocks.deleteProjectsByIds).toHaveBeenLastCalledWith(second.db, ["p1"]);
    expect(projectFolderWithheld("p1")).toBe(true);

    // And once it can be: it goes, and the project that was meant is made.
    mocks.deleteProjectsByIds.mockResolvedValue(1);
    const third = scriptedDb([
      { rpc: "create_project_with_memory", data: { id: "p2", name: "Acme" } },
      { table: "projects", op: "update" },
    ]);
    expect(await createProject(third.db, asked)).toMatchObject({ ok: true, project: { id: "p2" } });
    third.done();
    expect(mocks.deleteProjectsByIds).toHaveBeenLastCalledWith(third.db, ["p1"]);
    expect(projectFolderWithheld("p1")).toBe(false);
  });
});
