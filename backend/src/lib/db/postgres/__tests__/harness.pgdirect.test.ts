import { afterAll, beforeAll, expect, it } from "vitest";
import { comparison } from "./stack/compare";
import { id } from "./stack/seed";
import { connectDisposable, describeStack, openStack, settings } from "./stack/stack";

/** What the other suites rest on: that they run where they may, and that a difference would show. */
describeStack("the comparison of the drivers", () => {
  const both = comparison();
  const databases = async () => {
    const { rows } = await both.stack.owners.rest.query("select datname, oid from pg_database order by 1");
    return rows;
  };

  it.each([
    ["another marker", { ...settings, marker: "00000000-0000-4000-8000-000000000000" }],
    ["no marker", { ...settings, marker: "" }],
    ["the runtime role on another server", { ...settings, appUrl: "postgres://mike_app:x@database.invalid/mike" }],
  ])("changes nothing on a server given with %s", async (_, given) => {
    const before = await databases();
    await expect(openStack(given)).rejects.toThrow(/not the instance|different servers/);
    expect(await databases()).toEqual(before);
  });

  it("changes nothing on a server without a marker", async () => {
    const admin = await connectDisposable(settings);
    const before = await databases();
    await admin.query("alter table public.pg_direct_test_marker rename to pg_direct_test_marker_hidden");
    try {
      await expect(openStack()).rejects.toThrow("not the instance");
      expect(await databases()).toEqual(before);
    } finally {
      await admin.query("alter table public.pg_direct_test_marker_hidden rename to pg_direct_test_marker");
      await admin.end();
    }
  });

  /** Break the direct driver's copy, as a wrong statement would have, and see it noticed. */
  const noticed = async (table: string, change: string) => {
    const { direct } = both.stack.owners;
    await both.sameRows(["chats", "chat_messages", table]);
    await direct.query("begin");
    try {
      expect((await direct.query(change)).rowCount).toBeGreaterThan(0);
      await expect(both.sameRows(["chats", "chat_messages", table])).rejects.toThrow("to deeply equal");
    } finally {
      await direct.query("rollback");
    }
    await both.sameRows(["chats", "chat_messages", table]);
  };
  beforeAll(async () => {
    for (const title of ["First", "Second"]) {
      const { data } = await both.ok((db) => db.from("chats").insert({ user_id: id("users", 1), title }).select("id"), ["chats"]);
      expect(data).toHaveLength(1);
    }
    // Two rows alike but for the generated id of their chat.
    await both.prepare(`
      insert into public.chat_messages (chat_id, role, content)
      select id, 'user', '"hello"' from public.chats where title in ('First', 'Second') order by title`);
  });
  afterAll(() => both.sameRows(["chats", "chat_messages"]));

  it.each([
    ["an expiry a second later", "org_departure_archives", "update public.org_departure_archives set expires_at = expires_at + interval '1 second'"],
    ["an expiry without its microseconds", "org_departure_archives", "update public.org_departure_archives set expires_at = date_trunc('milliseconds', expires_at) + interval '1 microsecond'"],
    ["a time from the clock, an hour later", "chats", "update public.chats set created_at = created_at + interval '1 hour' where title = 'First'"],
    ["a time from the clock, a moment earlier", "chats", "update public.chats set created_at = created_at - interval '1 minute' where title = 'First'"],
    ["two children with their parents swapped", "chat_messages", `
      update public.chat_messages m set chat_id = other.id from public.chats own, public.chats other
      where own.id = m.chat_id and own.title in ('First', 'Second') and other.title in ('First', 'Second') and other.id <> own.id`],
    ["two children of one parent", "chat_messages", `
      update public.chat_messages set chat_id = (select id from public.chats where title = 'First')
      where chat_id = (select id from public.chats where title = 'Second')`],
  ])("notices %s", async (_, table, change) => {
    await noticed(table, change);
  });
});
