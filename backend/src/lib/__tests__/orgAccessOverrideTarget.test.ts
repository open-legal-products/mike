import { describe, expect, it } from "vitest";
import { findAssignableOrgMember, findAssignableOrgMembers, findOrgMemberByEmail } from "../orgAccessOverrides";
import { scriptedDb } from "../../__tests__/helpers/scriptedDb";

/** The one call it takes to give access: which member has the address, and is it confirmed? */
function memberLookup(user_id: string, role: string, email: string, confirmed = true) {
  return [{ rpc: "org_members_by_email", data: [{ user_id, email, role, confirmed }] }];
}

describe("organization override target shared by projects and skills", () => {
  it("normalizes the email and scopes membership to the resource's organization", async () => {
    const fake = scriptedDb([
      ...memberLookup("target", "member", "person@example.com"),
    ]);
    expect(
      await findAssignableOrgMember(
        fake.db,
        "org",
        " Person@Example.com ",
        "viewer",
        "creator",
        "private",
      ),
    ).toEqual({
      ok: true,
      member: {
        userId: "target",
        email: "person@example.com",
        orgRole: "member",
      },
    });
    expect(fake.calls[0].args).toEqual({ p_org_id: "org", p_emails: ["person@example.com"] });
    fake.done();
  });
  it.each([
    ["creator", "member", "private", "The creator is always an owner"],
    ["creator", "admin", "private", "The creator is always an owner"],
    ["creator", "owner", "private", "The creator is always an owner"],
    ["creator", "member", "organization", "The creator is always an owner"],
    [
      "someone",
      "owner",
      "organization",
      "Organization owners always own a public item",
    ],
  ])(
    "protects %s with org role %s on a %s item",
    async (user_id, role, visibility, detail) => {
      const fake = scriptedDb([
        ...memberLookup(user_id, role, "person@example.com"),
      ]);
      expect(
        await findAssignableOrgMember(
          fake.db,
          "org",
          "person@example.com",
          "viewer",
          "creator",
          visibility,
        ),
      ).toEqual({ ok: false, kind: "validation", detail });
      fake.done();
    },
  );
  it("lets an organization owner be shared a private item, like any other member", async () => {
    // Owning the organization gives no standing on a member's private
    // matter, so there is something to give them, and nothing to protect.
    const fake = scriptedDb([
      ...memberLookup("principal", "owner", "principal@example.com"),
    ]);
    expect(
      await findAssignableOrgMember(
        fake.db,
        "org",
        "principal@example.com",
        "viewer",
        "creator",
        "private",
      ),
    ).toEqual({
      ok: true,
      member: {
        userId: "principal",
        email: "principal@example.com",
        orgRole: "owner",
      },
    });
    fake.done();
  });
  it("lets an admin be shared with, or walled off, like any other member", async () => {
    // Administering the organization gives no standing on its content, so
    // there is nothing implicit here to protect.
    const fake = scriptedDb([
      ...memberLookup("manager", "admin", "manager@example.com"),
    ]);
    expect(
      await findAssignableOrgMember(
        fake.db,
        "org",
        "manager@example.com",
        "viewer",
        "creator",
        "organization",
      ),
    ).toEqual({
      ok: true,
      member: { userId: "manager", email: "manager@example.com", orgRole: "admin" },
    });
    fake.done();
  });
  it("allows a member when the resource's creator has been deleted", async () => {
    const fake = scriptedDb([
      ...memberLookup("target", "member", "person@example.com"),
    ]);
    expect(
      await findAssignableOrgMember(
        fake.db,
        "org",
        "person@example.com",
        "viewer",
        null,
        "private",
      ),
    ).toMatchObject({ ok: true });
    fake.done();
  });
  it("rejects a user outside the resource's organization", async () => {
    const fake = scriptedDb([{ rpc: "org_members_by_email", data: [] }]);
    expect(
      await findAssignableOrgMember(
        fake.db,
        "org",
        "person@example.com",
        "viewer",
        null,
        "private",
      ),
    ).toMatchObject({ ok: false, kind: "validation" });
    fake.done();
  });
  it.each(["owner", "editor", "viewer"] as const)(
    "gives no role to a member whose address is unconfirmed (%s)",
    async (role) => {
      const fake = scriptedDb(memberLookup("target", "member", "person@example.com", false));
      expect(
        await findAssignableOrgMember(fake.db, "org", "person@example.com", role, "creator", "private"),
      ).toEqual({ ok: false, kind: "validation", detail: expect.stringContaining("hasn't confirmed their email address") });
      fake.done();
    },
  );
  it("walls anybody off, and finds whom to remove, without the function a pending migration adds", async () => {
    const reads = [
      { table: "user_profiles", data: [{ user_id: "target", email: "person@example.com" }] },
      { table: "org_members", data: [{ user_id: "target", role: "member" }] },
    ];
    const member = { userId: "target", email: "person@example.com", orgRole: "member" };
    const deny = scriptedDb(reads);
    expect(
      await findAssignableOrgMember(deny.db, "org", " Person@Example.com", "deny", "creator", "private"),
    ).toEqual({ ok: true, member });
    expect(deny.calls[1].filters).toContainEqual(["eq", "org_id", "org"]);
    deny.done();

    const remove = scriptedDb(reads);
    expect(await findOrgMemberByEmail(remove.db, "org", "person@example.com")).toMatchObject({ ok: true, member });
    remove.done();

    const outsider = scriptedDb([reads[0], { table: "org_members", data: [] }]);
    expect(await findOrgMemberByEmail(outsider.db, "org", "person@example.com")).toMatchObject({ ok: false, kind: "not_found" });
    outsider.done();
  });
  it("finds more members than one answer from PostgREST may hold", async () => {
    const MAX_ROWS = 1000; // supabase/config.toml: the rest is left out, without an error
    const emails = Array.from({ length: MAX_ROWS + 1 }, (_, n) => `m${n}@example.com`);
    const db = {
      rpc: async (_name: string, { p_emails }: { p_emails: string[] }) => ({
        data: p_emails.slice(0, MAX_ROWS).map((email) => ({ user_id: email, email, role: "member", confirmed: true })),
        error: null,
      }),
    } as never;
    const found = await findAssignableOrgMembers(db, "org", emails, "viewer", null, "private");
    expect(found.ok && found.members.length).toBe(emails.length);
  });
  it("hands on the database's own error, whose code tells a pending migration apart", async () => {
    const missing = { code: "PGRST202", message: "Could not find the function" };
    const share = scriptedDb([{ rpc: "org_members_by_email", error: missing }]);
    const shared = await findAssignableOrgMember(share.db, "org", "person@example.com", "viewer", null, "private");
    expect(shared).toEqual({ ok: false, kind: "db_error", error: missing });
    share.done();

    const down = { code: "57P01", message: "terminating connection" };
    const remove = scriptedDb([{ table: "user_profiles", error: down }]);
    const removed = await findOrgMemberByEmail(remove.db, "org", "person@example.com");
    expect(removed).toEqual({ ok: false, kind: "db_error", error: down });
    remove.done();
  });
});
