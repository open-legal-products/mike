import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as operator from "../../lib/auth/builtin/operator";
import { authDriver } from "../../lib/auth/driver";
import type { Db } from "../../lib/db";
import { stackAccounts, stackDb } from "../helpers/stack";

// What follows an account to a new address (handle_user_email_updated in
// schema.sql), changed the way whoever runs the deployment changes one:
// GoTrue's admin API, or the function behind `npm run auth:admin -- set-email`.
// Gated like the other suites: it runs only against a real (local) stack.
const ready = process.env.SUPABASE_TEST_URL && process.env.SUPABASE_TEST_SERVICE_ROLE_KEY && process.env.SUPABASE_TEST_DB_URL;

/** Every table that shares something with an address: its key, and the column the address is in. */
const SHARES = [
  { table: "project_access_grants", key: "project_id", email: "email", by: "created_by" },
  { table: "chat_access_grants", key: "chat_id", email: "email", by: "created_by" },
  { table: "tabular_review_access_grants", key: "tabular_review_id", email: "email", by: "created_by" },
  { table: "skill_shares", key: "skill_id", email: "shared_with_email", by: "shared_by_user_id" },
  { table: "playbook_shares", key: "playbook_id", email: "shared_with_email", by: "shared_by_user_id" },
] as const;

(ready ? describe : describe.skip)("a changed address and what was shared with the old one", () => {
  let db: Db;
  let owner: Client;
  let sharer = "";
  const things: Record<string, string> = {};
  const made: string[] = [];
  const address = (name: string) => `${name}-${randomUUID().slice(0, 8)}@example.test`;

  async function account(email: string, confirmed: boolean): Promise<string> {
    const { data, error } = await stackAccounts().createUser({ email, password: "StackTest1!", email_confirm: confirmed });
    if (error || !data.user) throw error ?? new Error("No account was created");
    made.push(data.user.id);
    return data.user.id;
  }
  /** `confirmed`: whether whoever runs the deployment vouches for the new address. GoTrue's call here never says. */
  async function changeAddress(id: string, from: string, to: string, confirmed: boolean) {
    if (authDriver() === "builtin") {
      expect(await operator.setEmail(owner, from, to, confirmed)).toBe(id);
      return;
    }
    const { error } = await stackAccounts().updateUserById(id, { email: to });
    if (error) throw error;
  }
  const share = async (email: string, role: string) => {
    for (const { table, key, email: column, by } of SHARES) {
      const { error } = await db.from(table).insert({ [key]: things[key], [column]: email, role, [by]: sharer });
      if (error) throw new Error(`${table}: ${error.message}`);
    }
  };
  /** Table by table, the role each of these addresses has. */
  const rolesOf = async (...emails: string[]) => {
    const found: Record<string, Record<string, string>> = Object.fromEntries(emails.map((email) => [email, {}]));
    for (const { table, email: column } of SHARES) {
      const { data, error } = await db.from(table).select(`${column}, role`).in(column, emails);
      if (error) throw new Error(`${table}: ${error.message}`);
      for (const row of data as unknown as Record<string, string>[]) found[row[column]][table] = row.role;
    }
    return found;
  };
  const everywhere = (role: string) => Object.fromEntries(SHARES.map(({ table }) => [table, role]));

  beforeAll(async () => {
    db = stackDb();
    owner = new Client({ connectionString: process.env.SUPABASE_TEST_DB_URL });
    await owner.connect();
    sharer = await account(address("sharer"), true);
    const one = async (sql: string) => (await owner.query(sql, [sharer])).rows[0].id as string;
    things.project_id = await one("insert into public.projects (user_id, name) values ($1, 'Lease') returning id");
    things.chat_id = await one("insert into public.chats (user_id, title) values ($1, 'Lease') returning id");
    things.tabular_review_id = await one("insert into public.tabular_reviews (user_id, title, columns_config) values ($1, 'Lease', '[]') returning id");
    things.skill_id = await one("insert into public.skills (user_id, title, type) values ($1, 'Lease', 'assistant') returning id");
    things.playbook_id = await one("insert into public.playbooks (user_id, name, content_json) values ($1, 'Lease', '{}') returning id");
  });
  afterAll(async () => {
    for (const id of made.reverse()) await stackAccounts().deleteUser(id);
    await owner?.end();
  });

  it("covers every table that shares by address", async () => {
    // Not invitations, which are answered by whoever has the address then, nor
    // the copies of an address kept with what somebody did.
    const { rows } = await owner.query(`
      select c.table_name from information_schema.columns c
      join information_schema.columns r on r.table_schema = c.table_schema and r.table_name = c.table_name and r.column_name = 'role'
      where c.table_schema = 'public' and c.column_name in ('email', 'shared_with_email') and c.table_name <> 'org_invitations'
      order by 1`);
    expect(rows.map((row) => row.table_name)).toEqual(SHARES.map(({ table }) => table).sort());
  });

  it("goes with an account that had confirmed it, and the stronger role is kept", async () => {
    const [from, to] = [address("ada"), address("ada-new")];
    const id = await account(from, true);
    await share(from, "editor");
    await changeAddress(id, from, to, true);
    expect(await rolesOf(from, to)).toEqual({ [from]: {}, [to]: everywhere("editor") });

    // Somebody had shared all of it with the third address too, for less.
    const third = address("ada-third");
    await share(third, "viewer");
    await changeAddress(id, to, third, true);
    expect(await rolesOf(to, third)).toEqual({ [to]: {}, [third]: everywhere("editor") });
  });

  it("goes on with it when the new address is corrected, and is not left at the one in between", async () => {
    // GoTrue leaves an account confirmed when an administrator changes its
    // address, and the built-in command replaces a confirmed address only by
    // another one, so nothing is ever moved to an address and then stuck there.
    const [from, mistyped, right] = [address("eve"), address("eve-mistyped"), address("eve-right")];
    const id = await account(from, true);
    await share(from, "owner");
    await changeAddress(id, from, mistyped, true);
    const { rows } = await owner.query("select email_confirmed_at is not null as confirmed from auth.users where id = $1", [id]);
    expect(rows).toEqual([{ confirmed: true }]);
    await changeAddress(id, mistyped, right, true);
    await account(mistyped, true);
    expect(await rolesOf(from, mistyped, right)).toEqual({ [from]: {}, [mistyped]: {}, [right]: everywhere("owner") });
  });

  it("stays with the address when the account only claimed it", async () => {
    const [claimed, own] = [address("partner"), address("mallory")];
    const id = await account(claimed, false);
    await share(claimed, "owner");
    await changeAddress(id, claimed, own, false);
    expect(await rolesOf(claimed, own)).toEqual({ [claimed]: everywhere("owner"), [own]: {} });
    expect((await db.from("user_profiles").select("email").eq("user_id", id).single()).data).toEqual({ email: own });
    // Whoever really has the address finds it all there.
    const real = await account(claimed, true);
    expect(real).not.toBe(id);
    expect((await rolesOf(claimed))[claimed]).toEqual(everywhere("owner"));
  });

  // The built-in driver's command. A confirmed address given up for one nobody
  // had checked took the shares there, to whoever has it, and correcting the
  // mistake then left them behind.
  it("stays with the last confirmed address through a typo, however it is corrected", async () => {
    if (authDriver() !== "builtin") return;
    const setEmail = (from: string, to: string, confirmed: boolean) => operator.setEmail(owner, from, to, confirmed);
    const confirm = (email: string, confirmed: boolean) => operator.setConfirmed(owner, email, confirmed);
    const start = async () => {
      const [from, typo, right] = [address("vera"), address("vear"), address("vera-new")];
      const id = await account(from, true);
      await share(from, "owner");
      return { from, typo, right, id };
    };

    // Not confirmed: refused, and nothing has changed.
    const one = await start();
    await expect(setEmail(one.from, one.typo, false)).rejects.toMatchObject({ code: "55000" });
    expect(await rolesOf(one.from, one.typo)).toEqual({ [one.from]: everywhere("owner"), [one.typo]: {} });
    expect((await owner.query("select email, email_confirmed_at is not null as confirmed from auth.users where id = $1", [one.id])).rows)
      .toEqual([{ email: one.from, confirmed: true }]);
    await setEmail(one.from, one.right, true);
    expect(await rolesOf(one.from, one.right)).toEqual({ [one.from]: {}, [one.right]: everywhere("owner") });

    // Vouched for by mistake: the account is the typo's until it is corrected,
    // and takes everything with it when it is.
    const two = await start();
    await setEmail(two.from, two.typo, true);
    await setEmail(two.typo, two.right, true);
    expect(await rolesOf(two.from, two.typo, two.right)).toEqual({ [two.from]: {}, [two.typo]: {}, [two.right]: everywhere("owner") });

    // The confirmation withdrawn first: then nothing moves until somebody
    // confirms again, and never to the typo.
    const three = await start();
    await confirm(three.from, false);
    await setEmail(three.from, three.typo, false);
    await setEmail(three.typo, three.right, false);
    await confirm(three.right, true);
    expect(await rolesOf(three.from, three.typo, three.right)).toEqual({ [three.from]: everywhere("owner"), [three.typo]: {}, [three.right]: {} });
  });

  it("is not deleted either when an account that only claimed the address loses it", async () => {
    const [claimed, confirmed] = [address("claimed"), address("confirmed")];
    const [claimant, holder] = [await account(claimed, false), await account(confirmed, true)];
    await share(claimed, "viewer");
    await share(confirmed, "viewer");
    // GoTrue does this to an account that goes on with a phone number alone;
    // the built-in accounts always have an address, except in this transaction.
    await owner.query("begin");
    try {
      if (authDriver() === "builtin") await owner.query("alter table auth.users alter column email drop not null");
      await owner.query("update auth.users set email = null where id = any($1::uuid[])", [[claimant, holder]]);
      for (const { table, email } of SHARES) {
        const { rows } = await owner.query(`select ${email} as email from public.${table} where ${email} = any($1)`, [[claimed, confirmed]]);
        expect(rows, table).toEqual([{ email: claimed }]);
      }
    } finally {
      await owner.query("rollback");
    }
  });
});
