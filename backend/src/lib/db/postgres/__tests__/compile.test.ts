import { describe, expect, it } from "vitest";
import inventory from "../../../../../tools/db-surface-inventory.json";
import type { Db } from "../../types";
import { compileStatement } from "../compile";
import { parseSelect } from "../grammar";
import { fakeDb } from "./fakeConnections";
import { inventoryCatalog, SELECTS } from "./testCatalog";

/** The one statement a chain sends. */
async function sqlOf(chain: (db: Db) => PromiseLike<{ error: unknown }>): Promise<{ text: string; values: readonly string[] }> {
  const { db, sent } = fakeDb({ total: null, returned: "1", inserted: "1", body: "{}" });
  const { error } = await chain(db);
  expect(error).toBeNull();
  expect(sent).toHaveLength(1);
  return { text: sent[0].text, values: sent[0].values };
}
/** What stands around the rows of a list. */
const listed = (rows: string) =>
  `SELECT NULL AS total, pg_catalog.count(*) AS returned, coalesce(pg_catalog.json_agg(pgrst_row), '[]')::text AS body FROM (${rows}) AS pgrst_row`;
const written = (write: string, body = "NULL", inserted = "NULL") =>
  `WITH pgrst_row AS (${write}) SELECT pg_catalog.count(*) AS returned, ${inserted} AS inserted, ${body} AS body FROM pgrst_row`;
const LIST = "coalesce(pg_catalog.json_agg(pgrst_row), '[]')::text";
const ROW = "(pg_catalog.json_agg(pgrst_row) -> 0)::text";
const P = '"public"."projects"';

describe("select", () => {
  const filtered = (condition: string) => listed(`SELECT ${P}."id" FROM ${P} WHERE ${condition}`);
  it.each<[string, (db: Db) => PromiseLike<{ error: unknown }>, string, string[]]>([
    ["everything", (db) => db.from("projects").select("*"), listed(`SELECT ${P}.* FROM ${P}`), []],
    ["no list", (db) => (db.from("projects").select as () => any)(), listed(`SELECT ${P}.* FROM ${P}`), []],
    ["columns", (db) => db.from("projects").select(" id, name "), listed(`SELECT ${P}."id", ${P}."name" FROM ${P}`), []],
    ["eq", (db) => db.from("projects").select("id").eq("name", "x' or 1=1 --"), filtered(`${P}."name" = $1`), ["x' or 1=1 --"]],
    ["neq", (db) => db.from("projects").select("id").neq("name", 5), filtered(`${P}."name" <> $1`), ["5"]],
    ["gt", (db) => db.from("projects").select("id").gt("name", "a"), filtered(`${P}."name" > $1`), ["a"]],
    ["gte", (db) => db.from("projects").select("id").gte("name", "a"), filtered(`${P}."name" >= $1`), ["a"]],
    ["lt", (db) => db.from("projects").select("id").lt("name", "a"), filtered(`${P}."name" < $1`), ["a"]],
    ["lte", (db) => db.from("projects").select("id").lte("name", "a"), filtered(`${P}."name" <= $1`), ["a"]],
    ["ilike", (db) => db.from("projects").select("id").ilike("name", "%a*_"), filtered(`${P}."name" ILIKE $1`), ["%a%_"]],
    ["is", (db) => db.from("projects").select("id").is("name", null), filtered(`${P}."name" IS NULL`), []],
    ["in", (db) => db.from("projects").select("id").in("name", ["a", 'b"c\\', "{d,e}"]), filtered(`${P}."name" = ANY ($1)`), ['{"a","b\\"c\\\\","{d,e}"}']],
    ["in nothing", (db) => db.from("projects").select("id").in("name", []), filtered(`${P}."name" = ANY ($1)`), ["{}"]],
    ["not", (db) => db.from("projects").select("id").not("name", "is", null), filtered(`NOT (${P}."name" IS NULL)`), []],
    ["not eq", (db) => db.from("projects").select("id").not("name", "eq", "a"), filtered(`NOT (${P}."name" = $1)`), ["a"]],
    ["filter", (db) => db.from("projects").select("id").filter("name", "eq", "a"), filtered(`${P}."name" = $1`), ["a"]],
    ["filter is", (db) => db.from("projects").select("id").filter("name", "is", "null"), filtered(`${P}."name" IS NULL`), []],
    ["or", (db) => db.from("projects").select("id").or("name.is.null,created_at.lt.2026-01-01").eq("id", "x"),
      filtered(`(${P}."name" IS NULL OR ${P}."created_at" < $1) AND ${P}."id" = $2`), ["2026-01-01", "x"]],
    ["a JSON path", (db) => db.from("projects").select("id").eq("payload->base->>userId", "u"),
      filtered(`(${P}."payload" -> $1::text ->> $2::text) = $3`), ["base", "userId", "u"]],
    ["order", (db) =>
      db.from("projects").select("id").order("name").order("id", { ascending: false }).order("created_at", { ascending: false, nullsFirst: false }).order("tags", { nullsFirst: true }),
      listed(`SELECT ${P}."id" FROM ${P} ORDER BY ${P}."name" ASC, ${P}."id" DESC, ${P}."created_at" DESC NULLS LAST, ${P}."tags" ASC NULLS FIRST`), []],
    ["limit", (db) => db.from("projects").select("id").limit(5), listed(`SELECT ${P}."id" FROM ${P} LIMIT $1`), ["5"]],
    ["range", (db) => db.from("projects").select("id").range(10, 19), listed(`SELECT ${P}."id" FROM ${P} LIMIT $1 OFFSET $2`), ["10", "10"]],
    ["single", (db) => db.from("projects").select("id").single(), listed(`SELECT ${P}."id" FROM ${P}`).replace(LIST, ROW), []],
    ["maybeSingle", (db) => db.from("projects").select("id").maybeSingle(), listed(`SELECT ${P}."id" FROM ${P}`).replace(LIST, ROW), []],
    ["count", (db) => db.from("projects").select("id", { count: "exact" }).eq("name", "a"),
      filtered(`${P}."name" = $1`).replace("NULL AS total", "pg_catalog.count(*) AS total"), ["a"]],
    ["count beside a page", (db) => db.from("projects").select("id", { count: "exact" }).eq("name", "a").limit(1),
      listed(`SELECT ${P}."id" FROM ${P} WHERE ${P}."name" = $1 LIMIT $2`).replace(
        "NULL AS total", `(SELECT pg_catalog.count(*) FROM ${P} WHERE ${P}."name" = $1) AS total`), ["a", "1"]],
    ["NUL in text", (db) => db.from("projects").select("id").eq("name", "a\0b").ilike("name", "%\0%"), filtered("FALSE AND FALSE"), []],
    ["NUL in a list of text", (db) => db.from("projects").select("id").in("name", ["a\0b", "c"]), filtered(`${P}."name" = ANY ($1)`), ['{"c"}']],
    ["NUL elsewhere", (db) => db.from("projects").select("id").eq("id", "\0").neq("name", "\0"), filtered(`${P}."id" = $1 AND ${P}."name" <> $2`), ["\0", "\0"]],
    ["head", (db) => db.from("projects").select("id", { count: "exact", head: true }),
      listed(`SELECT ${P}."id" FROM ${P}`).replace("NULL AS total", "pg_catalog.count(*) AS total").replace(LIST, "NULL"), []],
  ])("%s", async (_, chain, text, values) => {
    expect(await sqlOf(chain)).toEqual({ text, values });
  });
});

describe("embedded relations", () => {
  const M = '"public"."org_members"';
  it("leaves out the parent when no related row passes, with !inner", async () => {
    const { text, values } = await sqlOf((db) =>
      db.from("org_members").select("role, organizations!inner(id)").is("organizations.deleted_at", null).eq("org_id", "o").eq("user_id", "u").maybeSingle());
    expect(text).toBe(
      listed(
        `SELECT ${M}."role", pg_catalog.row_to_json("pgrst_embed_1".*)::jsonb AS "organizations" FROM ${M}` +
          ` INNER JOIN LATERAL (SELECT "organizations_1"."id" FROM "public"."organizations" AS "organizations_1"` +
          ` WHERE "organizations_1"."deleted_at" IS NULL AND "organizations_1"."id" = ${M}."org_id") AS "pgrst_embed_1" ON TRUE` +
          ` WHERE ${M}."org_id" = $1 AND ${M}."user_id" = $2`,
      ).replace(LIST, ROW),
    );
    expect(values).toEqual(["o", "u"]);
  });

  it("keeps the parent without !inner", async () => {
    const { text } = await sqlOf((db) => db.from("org_members").select("organizations(*)"));
    expect(text).toContain('LEFT JOIN LATERAL (SELECT "organizations_1".* FROM');
  });

  it("collects the rows that point at the parent", async () => {
    const rows = `SELECT "notes_1"."id" FROM "public"."notes" AS "notes_1" WHERE "notes_1"."project_id" = ${P}."id"`;
    const items = `(SELECT pg_catalog.json_agg("item")::jsonb AS "rows" FROM (${rows}) AS "item") AS "pgrst_embed_1"`;
    const { text } = await sqlOf((db) => db.from("projects").select("id, notes(id)"));
    expect(text).toBe(listed(`SELECT ${P}."id", coalesce("pgrst_embed_1"."rows", '[]') AS "notes" FROM ${P} LEFT JOIN LATERAL ${items} ON TRUE`));
    const inner = await sqlOf((db) => db.from("projects").select("id, notes!inner(id)"));
    expect(inner.text).toContain(`INNER JOIN LATERAL ${items} ON "pgrst_embed_1"."rows" IS NOT NULL`);
  });

  it.each<[string, string, (db: Db) => PromiseLike<{ error: any }>]>([
    ["unrelated", "PGRST200", (db) => db.from("notes").select("id, organizations(id)")],
    ["related twice", "PGRST201", (db) => db.from("links").select("id, projects(id)")],
    ["filtered but not embedded", "PGRST108", (db) => db.from("org_members").select("id").is("organizations.deleted_at", null)],
    ["filtered in a write", "PGRST108", (db) => db.from("org_members").delete().is("organizations.deleted_at", null)],
  ])("refuses a relation %s, without sending anything", async (_, code, chain) => {
    const { db, sent } = fakeDb();
    expect((await chain(db)).error?.code).toBe(code);
    expect(sent).toEqual([]);
  });
});

describe("writes", () => {
  // The table, and no type: Postgres converts to the types the columns have now.
  const one = (table = P) => `pg_catalog.json_populate_record(null::${table}, $1::json) AS pgrst_body`;
  const many = `pg_catalog.json_populate_recordset(null::${P}, $1::json) AS pgrst_body`;
  it.each<[string, (db: Db) => PromiseLike<{ error: unknown }>, string, string[]]>([
    ["insert", (db) => db.from("projects").insert({ name: "x", tags: ["a"], id: undefined }),
      written(`INSERT INTO ${P} ("name", "tags") SELECT pgrst_body."name", pgrst_body."tags" FROM ${one()} RETURNING 1`),
      ['{"name":"x","tags":["a"]}']],
    ["insert a list", (db) => db.from("projects").insert([{ name: "x" }, { payload: [1] }]).select("id"),
      written(`INSERT INTO ${P} ("name", "payload") SELECT pgrst_body."name", pgrst_body."payload" FROM ${many} RETURNING ${P}."id"`, LIST),
      ['[{"name":"x"},{"payload":[1]}]']],
    ["insert defaults", (db) => db.from("projects").insert({}).select("id").single(),
      written(`INSERT INTO ${P} DEFAULT VALUES RETURNING ${P}."id"`, ROW), []],
    ["insert defaults, a row for each element", (db) => db.from("projects").insert([{}, {}]).select("id"),
      written(`INSERT INTO ${P} SELECT FROM pg_catalog.json_array_elements($1::json) RETURNING ${P}."id"`, LIST), ["[{},{}]"]],
    ["insert a bigint, as text", (db) => db.from("projects").insert({ payload: { deep: [9007199254740993n] } }),
      written(`INSERT INTO ${P} ("payload") SELECT pgrst_body."payload" FROM ${one()} RETURNING 1`),
      ['{"payload":{"deep":["9007199254740993"]}}']],
    ["update", (db) => db.from("projects").update({ name: "x" }).eq("id", "p").is("name", null),
      written(`UPDATE ${P} SET "name" = pgrst_body."name" FROM ${one()} WHERE ${P}."id" = $2 AND ${P}."name" IS NULL RETURNING 1`),
      ['{"name":"x"}', "p"]],
    ["update nothing", (db) => db.from("projects").update({ name: undefined }).eq("id", "p").select("id"),
      written(`SELECT ${P}."id" FROM ${P} WHERE FALSE`, LIST), []],
    ["insert nothing", (db) => db.from("projects").insert([]),
      written(`INSERT INTO ${P} SELECT FROM pg_catalog.json_array_elements($1::json) RETURNING 1`), ["[]"]],
    ["delete", (db) => db.from("projects").delete().in("id", ["p"]).select("*"),
      written(`DELETE FROM ${P} WHERE ${P}."id" = ANY ($1) RETURNING ${P}.*`, LIST), ['{"p"}']],
    ["upsert, ignoring", (db) => db.from("shares").upsert({ chat_id: "c", email: "e" }, { onConflict: "chat_id, email", ignoreDuplicates: true }),
      written(`INSERT INTO "public"."shares" ("chat_id", "email") SELECT pgrst_body."chat_id", pgrst_body."email" FROM ${one('"public"."shares"')} ON CONFLICT ("chat_id", "email") DO NOTHING RETURNING 1`),
      ['{"chat_id":"c","email":"e"}']],
  ])("%s", async (_, chain, text, values) => {
    expect(await sqlOf(chain)).toEqual({ text, values });
  });

  it("upsert, merging: every given column is replaced, and inserted rows counted", async () => {
    const { text } = await sqlOf((db) => db.from("shares").upsert({ chat_id: "c", email: "e", role: "r" }));
    expect(text).toContain('ON CONFLICT ("chat_id", "email") DO UPDATE SET "chat_id" = EXCLUDED."chat_id", "email" = EXCLUDED."email", "role" = EXCLUDED."role"');
    expect(text).toContain("nullif(pg_catalog.current_setting('pgrst.inserted', true), '')::int AS inserted");
  });

  it("commits a write followed by single() only if it returned one row", async () => {
    const { db, sent } = fakeDb({ returned: "1", inserted: null, body: "{}" });
    await db.from("projects").update({ name: "x" }).eq("id", "p").select("id").single();
    await db.from("projects").update({ name: "x" }).eq("id", "p").select("id").maybeSingle();
    await db.from("projects").select("id");
    expect(sent.map(({ via }) => via)).toEqual(["queryIf", "query", "read"]);
  });

  it("refuses a column the table does not have, and an upsert without a target", async () => {
    const { db, sent } = fakeDb();
    expect((await db.from("projects").insert({ 'name") values (1); --': 1 })).error).toMatchObject({
      code: "PGRST204",
      message: `Could not find the 'name") values (1); --' column of 'projects' in the schema cache`,
    });
    expect((await db.from("keyless").upsert({ a: 1 })).error?.code).toBe("PGRST100");
    expect(sent).toEqual([]);
  });
});

describe("a write without a filter", () => {
  // It would write every row of the table. Supabase's `safeupdate` refuses it too.
  it.each<[string, string, (db: Db) => PromiseLike<{ error: any; status: number }>]>([
    ["update", "UPDATE", (db) => db.from("projects").update({ name: "x" })],
    ["update, returned", "UPDATE", (db) => db.from("projects").update({ name: "x" }).select("id")],
    ["delete", "DELETE", (db) => db.from("projects").delete()],
    ["delete, returned", "DELETE", (db) => db.from("projects").delete().select("id").maybeSingle()],
  ])("refuses an %s, without sending anything", async (_, verb, chain) => {
    const { db, sent } = fakeDb();
    const { error, status } = await chain(db);
    expect({ code: error?.code, message: error?.message, status }).toEqual({ code: "21000", message: `${verb} requires a WHERE clause`, status: 400 });
    expect(sent).toEqual([]);
  });

  it("still sends an update that sets nothing, and an insert", async () => {
    await sqlOf((db) => db.from("projects").update({ name: undefined }));
    await sqlOf((db) => db.from("projects").insert({ name: "x" }));
  });
});

describe("rpc", () => {
  const args = (columns: string) => `pg_catalog.json_to_record($1::json) AS pgrst_body(${columns})`;
  /** The function as the catalog knew it, or nothing is called. */
  const called = (signature: string, oid: number, rows: string, body: string) => {
    const current = `'"public".${signature}'::pg_catalog.regprocedure::pg_catalog.oid = ${oid}::pg_catalog.oid`;
    return `WITH pgrst_row AS MATERIALIZED (${rows} WHERE ${current}) SELECT ${current} AS current, pg_catalog.count(*) AS returned, ${body} AS body FROM pgrst_row`;
  };
  it.each<[string, (db: Db) => PromiseLike<{ error: unknown }>, string, string[]]>([
    ["without arguments", (db) => db.rpc("version"),
      called('"version"()', 501, 'SELECT "public"."version"() AS value', "(pg_catalog.json_agg(pgrst_row.value) -> 0)::text"), []],
    ["returning rows", (db) => db.rpc("claim", { p_limit: 1, p_kinds: ["a"] }),
      called('"claim"(integer, text[])', 502, `SELECT pgrst_call.* FROM ${args('"p_limit" integer, "p_kinds" text[]')}, LATERAL "public"."claim"("p_limit" => pgrst_body."p_limit", "p_kinds" => pgrst_body."p_kinds") AS pgrst_call`, LIST),
      ['{"p_limit":1,"p_kinds":["a"]}']],
    ["leaving out a default", (db) => db.rpc("claim", { p_limit: 1, p_kinds: undefined }),
      called('"claim"(integer, text[])', 502, `SELECT pgrst_call.* FROM ${args('"p_limit" integer')}, LATERAL "public"."claim"("p_limit" => pgrst_body."p_limit") AS pgrst_call`, LIST),
      ['{"p_limit":1}']],
    ["returning nothing", (db) => db.rpc("touch", { p_id: "x" }),
      called('"touch"(uuid)', 503, `SELECT "public"."touch"("p_id" => pgrst_body."p_id") AS value FROM ${args('"p_id" uuid')}`, "NULL"), ['{"p_id":"x"}']],
    ["with a bigint, as text", (db) => db.rpc("touch", { p_id: 9007199254740993n }),
      called('"touch"(uuid)', 503, `SELECT "public"."touch"("p_id" => pgrst_body."p_id") AS value FROM ${args('"p_id" uuid')}`, "NULL"), ['{"p_id":"9007199254740993"}']],
  ])("%s", async (_, chain, text, values) => {
    expect(await sqlOf(chain)).toEqual({ text, values });
  });

  it.each<[string, string, Record<string, unknown> | undefined, string]>([
    ["a function that is not there", "nope", undefined, "Could not find the function public.nope without parameters in the schema cache"],
    ["a missing argument", "claim", {}, "Could not find the function public.claim without parameters in the schema cache"],
    ["an unknown argument", "claim", { p_limit: 1, "x); drop table projects; --": 1 }, "Could not find the function public.claim(p_limit, x); drop table projects; --) in the schema cache"],
  ])("refuses %s, without sending anything", async (_, name, given, message) => {
    const { db, sent } = fakeDb();
    expect((await db.rpc(name, given)).error).toMatchObject({ code: "PGRST202", message });
    expect((await db.rpc("either", { a: 1 })).error?.code).toBe("PGRST203");
    expect(sent).toEqual([]);
  });
});

describe("hostile names", () => {
  const NAMES = ['id"; drop table projects; --', "id' or '1'='1", "id/**/", "pg_catalog.pg_shadow", "id::text", "(select 1)", "ïd", "a".repeat(64)];
  const places: [string, (db: Db, name: string) => PromiseLike<{ data: unknown; error: any }>][] = [
    ["a table", (db, name) => db.from(name).select("*")],
    ["a written table", (db, name) => db.from(name).insert({ id: 1 })],
    ["a selected column", (db, name) => db.from("projects").select(name)],
    ["a returned column", (db, name) => db.from("projects").delete().eq("id", "x").select(name)],
    ["a filtered column", (db, name) => db.from("projects").select("id").eq(name, 1)],
    ["a JSON key", (db, name) => db.from("projects").select("id").eq(`payload->>${name}`, 1)],
    ["an operator", (db, name) => db.from("projects").select("id").filter("id", name, 1)],
    ["an is value", (db, name) => db.from("projects").select("id").filter("id", "is", name)],
    ["an alternative", (db, name) => db.from("projects").select("id").or(`${name}.is.null`)],
    ["an ordering column", (db, name) => db.from("projects").select("id").order(name)],
    ["a conflict target", (db, name) => db.from("projects").upsert({ id: 1 }, { onConflict: name })],
    ["a written column", (db, name) => db.from("projects").update({ [name]: 1 })],
    ["a function", (db, name) => db.rpc(name)],
    ["an argument", (db, name) => db.rpc("version", { [name]: 1 })],
    ["a limit", (db, name) => db.from("projects").select("id").limit(name as unknown as number)],
    ["a range", (db, name) => db.from("projects").select("id").range(0, name as unknown as number)],
  ];
  it.each(places)("never reach SQL as %s", async (_, chain) => {
    for (const name of NAMES) {
      const { db, sent } = fakeDb();
      const { error, data } = await chain(db, name);
      expect([name, data, error?.code]).toEqual([name, null, expect.stringMatching(/^PGRST(100|108|202|204)$/)]);
      expect(sent).toEqual([]);
    }
  });

  it("are asked about, not run, when they are well formed but unknown", async () => {
    // Postgres reads `t.f` as f(t) when f is a function, so the name alone is not safe to run.
    const { db, sent } = fakeDb();
    const { error } = await db.from("projects").delete().eq("pg_terminate_backend", "x");
    expect(error).toMatchObject({ code: "42703", message: "column projects.pg_terminate_backend does not exist" });
    expect(sent.map(({ text }) => text.slice(0, 20))).toEqual(["EXPLAIN WITH pgrst_r"]);
  });

  it("reach only the public schema", async () => {
    const { db } = fakeDb();
    for (const table of ["pg_shadow", "pg_authid", "users", "information_schema"]) {
      expect((await db.from(table).select("*")).error?.code).toBe("PGRST205");
    }
    for (const name of ["pg_read_file", "set_config", "pg_sleep"]) expect((await db.rpc(name)).error?.code).toBe("PGRST202");
  });
});

describe("hostile values", () => {
  const VALUES = ["'", '"', "\\", "$1", "$$", "; drop table projects; --", "/*", "{", "}", ",", "NULL", "\u2028", "漢", "x".repeat(10_000)];
  const chains: [string, (db: Db, value: string) => PromiseLike<{ error: unknown }>][] = [
    ["eq", (db, value) => db.from("projects").select("id").eq("name", value)],
    ["ilike", (db, value) => db.from("projects").select("id").ilike("name", value)],
    ["in", (db, value) => db.from("projects").select("id").in("name", [value, value])],
    ["not", (db, value) => db.from("projects").select("id").not("name", "eq", value)],
    ["a quoted alternative", (db, value) => db.from("projects").select("id").or(`name.eq."${value.replace(/["\\]/g, "\\$&")}"`)],
    ["insert", (db, value) => db.from("projects").insert({ name: value, payload: { [value]: value } })],
    ["update", (db, value) => db.from("projects").update({ name: value }).eq("name", value)],
    ["an argument", (db, value) => db.rpc("touch", { p_id: value })],
  ];
  it.each(chains)("are bound, so the text of a statement is the same whatever they are: %s", async (_, chain) => {
    const plain = await sqlOf((db) => chain(db, "plain"));
    for (const value of VALUES) {
      const { text, values } = await sqlOf((db) => chain(db, value));
      expect(text).toBe(plain.text);
      expect(values).toHaveLength(plain.values.length);
    }
  });
});

describe("everything the backend sends", () => {
  const catalog = inventoryCatalog();
  const select = (table: string, columns: string) =>
    compileStatement(catalog, {
      verb: "select", table, selection: parseSelect(columns), filters: [], order: [], limit: null, offset: 0, count: false, head: false, rows: "many",
    });
  /** A statement is keywords, bound values and quoted names; the names are the catalog's. */
  const names = (text: string) => [...text.matchAll(/"((?:[^"]|"")*)"/g)].map(([, name]) => name);

  it("compiles every select list against every table it is used with", () => {
    expect(new Set(SELECTS.map(([, columns]) => columns)).size).toBe(265);
    for (const [table, columns] of SELECTS) {
      if (table === "(untraced)") continue;
      const { text, values, unknownColumn } = select(table, columns);
      expect([table, columns, unknownColumn, values]).toEqual([table, columns, null, []]);
      for (const name of names(text)) expect(name).toMatch(/^[a-z][a-z0-9_]*$/);
    }
  });

  it("compiles every conflict target", () => {
    for (const target of Object.keys(inventory.onConflictTargets)) {
      const columns = target.split(",");
      const table = catalog.relations.get("projects");
      const relations = new Map([["projects", { ...table!, columns: new Map(columns.map((name) => [name, "text"])) }]]);
      const { text, unknownColumn } = compileStatement({ ...catalog, relations }, {
        verb: "upsert", table: "projects", payload: { json: "{}", columns, many: false }, onConflict: columns, ignoreDuplicates: true,
        filters: [], returning: null, rows: "many",
      });
      expect(unknownColumn).toBeNull();
      expect(text).toContain(`ON CONFLICT (${columns.map((name) => `"${name}"`).join(", ")}) DO NOTHING`);
    }
  });
});
