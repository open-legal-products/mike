import { describe, expect, it } from "vitest";
import { findAssignableOrgMember } from "../orgAccessOverrides";
import { scriptedDb } from "../../__tests__/helpers/scriptedDb";

/** The one call a lookup makes: which member has the address, and is it confirmed? */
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
  it.each(["owner", "editor", "viewer", "deny"] as const)(
    "gives no role to a member whose address is unconfirmed, and only walls them off (%s)",
    async (role) => {
      const fake = scriptedDb(memberLookup("target", "member", "person@example.com", false));
      expect(
        await findAssignableOrgMember(fake.db, "org", "person@example.com", role, "creator", "private"),
      ).toEqual(
        role === "deny"
          ? { ok: true, member: { userId: "target", email: "person@example.com", orgRole: "member" } }
          : { ok: false, kind: "validation", detail: expect.stringContaining("hasn't confirmed their email address") },
      );
      fake.done();
    },
  );
  it("reports a database failure distinctly from an invalid target", async () => {
    const fake = scriptedDb([
      { rpc: "org_members_by_email", error: { message: "query failed" } },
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
    ).toEqual({ ok: false, kind: "db_error", error: "query failed" });
    fake.done();
  });
});
