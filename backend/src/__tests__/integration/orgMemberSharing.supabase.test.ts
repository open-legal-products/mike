import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Db } from "../../lib/db";
import { grantProjectAccess, revokeProjectAccess } from "../../modules/projects/projects.access";
import { revokePlaybookShare, sharePlaybook } from "../../modules/playbooks/playbooks.sharing";
import { deleteSkillShare, shareSkill } from "../../modules/skills/skills.sharing";
import { stackAccounts, stackDb } from "../helpers/stack";

// An organization's items are shared with members by address, and the share is
// recorded against the account (orgAccessOverrides.ts). user_profiles has an
// address from the moment it is entered, so on a real database: does an address
// nobody confirmed lead to the account that typed it?
// Gated like the other suites: it runs only against a real (local) stack.
/** Better Auth's column says it; the built-in sign-in's own follows. */
const [confirmed, unconfirmed] = process.env.AUTH_DRIVER === "builtin"
  ? ["email_verified = true", "email_verified = false"]
  : ["email_confirmed_at = now()", "email_confirmed_at = null"];

const ready = process.env.SUPABASE_TEST_URL && process.env.SUPABASE_TEST_SERVICE_ROLE_KEY && process.env.SUPABASE_TEST_DB_URL;

(ready ? describe : describe.skip)("sharing an organization's items by address", () => {
  let db: Db;
  let sql: Client;
  let org = "";
  const address = (name: string) => `${name}-${randomUUID().slice(0, 8)}@example.test`;
  const owner = { id: "", email: address("owner") };
  const member = { id: "", email: address("member") };
  const items = { project: "", skill: "", playbook: "" };
  const OVERRIDES = { project: "project_org_access_overrides", skill: "skill_org_access_overrides", playbook: "playbook_org_access_overrides" };

  const account = async (email: string) => {
    const { data, error } = await stackAccounts().createUser({ email, password: "StackTest1!", email_confirm: true });
    if (error || !data.user) throw error ?? new Error("No account was created");
    return data.user.id;
  };
  /** Each kind of item shared the way its route shares it; whether it was, or what was wrong. */
  const share = async (email: string, role: string) => {
    const by = { userId: owner.id, userEmail: owner.email };
    const project = await grantProjectAccess(db, { ...by, projectId: items.project, body: { email, role } });
    const skill = await shareSkill(db, { ...by, skillId: items.skill, emails: [email], role });
    const playbook = await sharePlaybook(owner.id, owner.email, items.playbook, { emails: [email], role }, db)
      .then(() => ({ ok: true as const }), (error: Error) => ({ ok: false as const, detail: error.message }));
    return [project, skill, playbook].map((result) => (result.ok ? "shared" : "detail" in result ? result.detail : result.kind));
  };
  /** The member's role on each taken back the way its route does it; what was wrong, if anything. */
  const takeBack = async (email: string) => {
    const by = { userId: owner.id, userEmail: owner.email };
    const project = await revokeProjectAccess(db, { ...by, projectId: items.project, targetEmail: email });
    const skill = await deleteSkillShare(db, { ...by, skillId: items.skill, shareId: member.id });
    const playbook = await revokePlaybookShare(owner.id, owner.email, items.playbook, member.id, db)
      .then(() => ({ ok: true as const }), (error: Error) => ({ ok: false as const, detail: error.message }));
    return [project, skill, playbook].map((result) => (result.ok ? "removed" : "detail" in result ? result.detail : result.kind));
  };
  const rolesOf = async (userId: string) => {
    const found: Record<string, string | undefined> = {};
    for (const [kind, table] of Object.entries(OVERRIDES)) {
      const { rows } = await sql.query(`select role from public.${table} where user_id = $1`, [userId]);
      found[kind] = rows[0]?.role;
    }
    return found;
  };
  const allOf = (role: string | undefined) => ({ project: role, skill: role, playbook: role });

  beforeAll(async () => {
    db = stackDb();
    sql = new Client({ connectionString: process.env.SUPABASE_TEST_DB_URL });
    await sql.connect();
    owner.id = await account(owner.email);
    member.id = await account(member.email);
    const one = async (text: string, values: unknown[]) => (await sql.query(text, values)).rows[0].id as string;
    org = await one("insert into public.organizations (name, created_by) values ('Sharing', $1) returning id", [owner.id]);
    await sql.query("insert into public.org_members (org_id, user_id, role) values ($1, $2, 'owner'), ($1, $3, 'member')", [org, owner.id, member.id]);
    items.project = await one("insert into public.projects (user_id, org_id, name) values ($1, $2, 'Lease') returning id", [owner.id, org]);
    items.skill = await one("insert into public.skills (user_id, org_id, title, type) values ($1, $2, 'Lease', 'assistant') returning id", [owner.id, org]);
    items.playbook = await one("insert into public.playbooks (user_id, org_id, name, content_json) values ($1, $2, 'Lease', '{}') returning id", [owner.id, org]);
  }, 30_000);
  afterAll(async () => {
    if (!sql) return;
    for (const [table, id] of [["projects", items.project], ["skills", items.skill], ["playbooks", items.playbook], ["organizations", org]]) {
      if (id) await sql.query(`delete from public.${table} where id = $1`, [id]);
    }
    for (const id of [member.id, owner.id]) if (id) await stackAccounts().deleteUser(id);
    await sql.end();
  });

  it("gives a role to the member who has confirmed it, and to nobody who only claims it", async () => {
    expect(await share(` ${member.email.toUpperCase()}`, "viewer")).toEqual(["shared", "shared", "shared"]);
    expect(await rolesOf(member.id)).toEqual(allOf("viewer"));

    // Their account is given somebody else's address, which nobody has checked.
    // The profile follows at once, and shows it to whoever shares.
    const claimed = address("general-counsel");
    await sql.query(`update auth.users set ${unconfirmed} where id = $1`, [member.id]);
    await sql.query("update auth.users set email = $2 where id = $1", [member.id, claimed]);
    expect((await sql.query("select email from public.user_profiles where user_id = $1", [member.id])).rows).toEqual([{ email: claimed }]);
    const refused = "This member hasn't confirmed their email address yet, so they can't be given access";
    expect(await share(claimed, "owner")).toEqual([refused, refused, refused]);
    expect(await rolesOf(member.id)).toEqual(allOf("viewer"));

    // Access can still be taken from them, by the address they are shown under.
    expect(await takeBack(claimed)).toEqual(["removed", "removed", "removed"]);
    expect(await rolesOf(member.id)).toEqual(allOf(undefined));
    expect(await share(claimed, "deny")).toEqual(["shared", "shared", "shared"]);
    expect(await rolesOf(member.id)).toEqual(allOf("deny"));

    // But not where that would let them in: every member can open these now.
    const open = async (visibility: string) => {
      for (const [table, id] of [["projects", items.project], ["skills", items.skill], ["playbooks", items.playbook]]) {
        await sql.query(`update public.${table} set visibility = $1 where id = $2`, [visibility, id]);
      }
    };
    await open("organization");
    expect(await takeBack(claimed)).toEqual([refused, refused, refused]);
    expect(await rolesOf(member.id)).toEqual(allOf("deny"));

    await sql.query(`update auth.users set ${confirmed} where id = $1`, [member.id]);
    expect(await takeBack(claimed)).toEqual(["removed", "removed", "removed"]);
    expect(await rolesOf(member.id)).toEqual(allOf(undefined));
    await open("private");
    expect(await share(claimed, "editor")).toEqual(["shared", "shared", "shared"]);
    expect(await rolesOf(member.id)).toEqual(allOf("editor"));
  });

  it("goes by the account's own address, whatever its profile says", async () => {
    // As it would be for an account whose profile somebody could write.
    const copied = address("copied");
    await sql.query("update public.user_profiles set email = $2 where user_id = $1", [member.id, copied]);
    const [refused] = await share(copied, "owner");
    expect(refused).toMatch(/hasn't confirmed/);
    expect(await rolesOf(member.id)).toEqual(allOf("editor"));
  });

  it("is not for anyone else to look up", async () => {
    const { rows } = await sql.query(
      `select r.rolname from pg_roles r where r.rolname in ('anon', 'mike_auth', 'mike_accounts')
         and has_function_privilege(r.oid, 'public.org_members_by_email(uuid, text[])', 'execute')`);
    expect(rows).toEqual([]);
  });

  it("answers a signed-in caller about an organization of their own, and no other", async () => {
    // As a request that acts as its user asks (DB_ACCESS_MODE=user): the role
    // and the token's subject are what the Data API sets for one.
    const asked = async (userId: string) => {
      await sql.query("begin");
      try {
        await sql.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: userId, role: "authenticated" })]);
        await sql.query("set local role authenticated");
        const { rows } = await sql.query("select user_id from public.org_members_by_email($1, $2)", [org, [owner.email]]);
        return rows.map((row) => row.user_id);
      } finally {
        await sql.query("rollback");
      }
    };
    const outsider = await account(address("outsider"));
    try {
      expect(await asked(owner.id)).toEqual([owner.id]);
      expect(await asked(outsider)).toEqual([]);
    } finally {
      await stackAccounts().deleteUser(outsider);
    }
  });
});
