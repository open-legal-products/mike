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
/** What is read of a project left behind that nothing was put in. */
const unused = [{ table: "documents", data: [] }, { table: "chats", data: [] }, { table: "tabular_reviews", data: [] }];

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
    const second = scriptedDb(unused);
    expect(await createProject(second.db, asked)).toMatchObject({ ok: false, kind: "db_error" });
    second.done();
    expect(mocks.deleteProjectsByIds).toHaveBeenLastCalledWith(second.db, ["p1"]);
    expect(projectFolderWithheld("p1")).toBe(true);

    // And once it can be: it goes, and the project that was meant is made.
    mocks.deleteProjectsByIds.mockResolvedValue(1);
    const third = scriptedDb([
      ...unused,
      { rpc: "create_project_with_memory", data: { id: "p2", name: "Acme" } },
      { table: "projects", op: "update" },
    ]);
    expect(await createProject(third.db, asked)).toMatchObject({ ok: true, project: { id: "p2" } });
    third.done();
    expect(mocks.deleteProjectsByIds).toHaveBeenLastCalledWith(third.db, ["p1"]);
    expect(projectFolderWithheld("p1")).toBe(false);
  });

  // It was there to open all the while. What the person has put in it since
  // is theirs: it stays, a project like any other, and gets a folder.
  it.each([
    ["a document", [{ table: "documents", data: [{ id: "d1" }] }, { table: "chats", data: [] }, { table: "tabular_reviews", data: [] }]],
    ["a chat", [{ table: "documents", data: [] }, { table: "chats", data: [{ id: "c1" }] }, { table: "tabular_reviews", data: [] }]],
    ["a review", [{ table: "documents", data: [] }, { table: "chats", data: [] }, { table: "tabular_reviews", data: [{ id: "t1" }] }]],
  ])("is not taken back once it holds %s", async (_what, holding) => {
    mocks.deleteProjectsByIds.mockRejectedValue(new Error("still away"));
    const refused = { table: "projects", op: "update", error: { message: "the database is away" } } as const;
    const first = scriptedDb([{ rpc: "create_project_with_memory", data: { id: "p9", name: "Acme" } }, refused, refused]);
    expect((await createProject(first.db, asked)).ok).toBe(false);
    first.done();
    expect(projectFolderWithheld("p9")).toBe(true);

    mocks.deleteProjectsByIds.mockClear();
    mocks.deleteProjectsByIds.mockResolvedValue(1);
    const next = scriptedDb([
      ...holding,
      { rpc: "create_project_with_memory", data: { id: "p10", name: "Acme" } },
      { table: "projects", op: "update" },
    ]);
    expect(await createProject(next.db, asked)).toMatchObject({ ok: true, project: { id: "p10" } });
    next.done();
    expect(mocks.deleteProjectsByIds).not.toHaveBeenCalled();
    expect(next.calls[0].filters).toContainEqual(["eq", "project_id", "p9"]);
    expect(projectFolderWithheld("p9")).toBe(false);
  });

  // Whether it has been used could not be read: it is not taken back on a
  // guess, and nothing is made until it can be read.
  it("is not taken back while what it holds cannot be read", async () => {
    mocks.deleteProjectsByIds.mockRejectedValue(new Error("still away"));
    const away = { message: "the database is away" };
    const refused = { table: "projects", op: "update", error: away } as const;
    const first = scriptedDb([{ rpc: "create_project_with_memory", data: { id: "p11", name: "Acme" } }, refused, refused]);
    expect((await createProject(first.db, asked)).ok).toBe(false);
    first.done();

    mocks.deleteProjectsByIds.mockClear();
    const next = scriptedDb([{ table: "documents", data: [] }, { table: "chats", error: away }, { table: "tabular_reviews", data: [] }]);
    expect(await createProject(next.db, asked)).toEqual({ ok: false, kind: "db_error", error: away });
    next.done();
    expect(mocks.deleteProjectsByIds).not.toHaveBeenCalled();
    expect(projectFolderWithheld("p11")).toBe(true);

    // Left as the other tests find it: taken back once it can be.
    mocks.deleteProjectsByIds.mockResolvedValue(1);
    const last = scriptedDb([...unused, { rpc: "create_project_with_memory", data: { id: "p12", name: "Acme" } }, { table: "projects", op: "update" }]);
    expect((await createProject(last.db, asked)).ok).toBe(true);
    last.done();
  });
});
