import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "../../types";
import { StatementError } from "../errors";
import { fakeDb } from "./fakeConnections";
import { CATALOG, catalogOf } from "./testCatalog";

afterEach(() => vi.useRealTimers());

const reply = (returned: number, body: string | null = "[]", rest: Record<string, string | null> = {}) => ({
  total: null, returned: String(returned), inserted: null, body, ...rest,
});
const missingColumn = () => new StatementError({ code: "42703", message: "column projects.x does not exist" }, 400);

describe("answers", () => {
  it.each<[string, ReturnType<typeof reply>, (db: Db) => PromiseLike<unknown>, unknown]>([
    ["rows", reply(1, '[{"id":1}]'), (db) => db.from("projects").select("id"), { data: [{ id: 1 }], count: null, status: 200 }],
    ["a page of a counted list", reply(1, "[{}]", { total: "9" }), (db) => db.from("projects").select("id", { count: "exact" }).limit(1), { data: [{}], count: 9, status: 206 }],
    ["a whole counted list", reply(1, "[{}]", { total: "1" }), (db) => db.from("projects").select("id", { count: "exact" }), { data: [{}], count: 1, status: 200 }],
    ["a count alone", reply(4, null, { total: "4" }), (db) => db.from("projects").select("id", { count: "exact", head: true }), { data: null, count: 4, status: 200 }],
    ["one row", reply(1, '{"id":1}'), (db) => db.from("projects").select("id").single(), { data: { id: 1 }, count: null, status: 200 }],
    ["perhaps a row", reply(0, null), (db) => db.from("projects").select("id").maybeSingle(), { data: null, count: null, status: 200 }],
    ["an insert", reply(1, null), (db) => db.from("projects").insert({ name: "x" }), { data: null, count: null, status: 201 }],
    ["an update", reply(1, null), (db) => db.from("projects").update({ name: "x" }).eq("id", 1), { data: null, count: null, status: 204 }],
    ["an update, returned", reply(1, "[{}]"), (db) => db.from("projects").update({ name: "x" }).eq("id", 1).select("id"), { data: [{}], count: null, status: 200 }],
    ["a delete", reply(1, null), (db) => db.from("projects").delete().eq("id", 1), { data: null, count: null, status: 204 }],
    ["an upsert that inserted", reply(2, null, { inserted: "1" }), (db) => db.from("projects").upsert([{ id: 1 }, { id: 2 }]), { data: null, count: null, status: 201 }],
    ["an upsert that updated", reply(1, null, { inserted: "0" }), (db) => db.from("projects").upsert({ id: 1 }), { data: null, count: null, status: 200 }],
    ["a scalar", reply(1, "5"), (db) => db.rpc("version"), { data: 5, count: null, status: 200 }],
    ["a void function", reply(1, null), (db) => db.rpc("touch", { p_id: "x" }), { data: null, count: null, status: 204 }],
  ])("%s", async (_, row, chain, answer) => {
    expect(await chain(fakeDb(row).db)).toEqual({ error: null, ...(answer as object) });
  });

  it("has a status for writing nothing", async () => {
    const nothing = reply(0, null);
    expect(await fakeDb(nothing).db.from("projects").insert([])).toEqual({ data: null, error: null, count: null, status: 201 });
    expect(await fakeDb(nothing).db.from("projects").upsert([])).toEqual({ data: null, error: null, count: null, status: 200 });
    expect(await fakeDb(nothing).db.from("projects").update({ name: undefined })).toEqual({ data: null, error: null, count: null, status: 204 });
  });

  it("refuses the wrong number of rows for single() and maybeSingle()", async () => {
    expect(await fakeDb(reply(0, null)).db.from("projects").select("id").single()).toEqual({
      data: null, count: null, status: 406,
      error: { code: "PGRST116", message: "Cannot coerce the result to a single JSON object", details: "The result contains 0 rows", hint: null },
    });
    expect((await fakeDb(reply(2)).db.from("projects").select("id").single()).error?.details).toBe("The result contains 2 rows");
    expect((await fakeDb(reply(2)).db.from("projects").select("id").maybeSingle()).error).toMatchObject({
      code: "PGRST116", details: "Results contain 2 rows, application/vnd.pgrst.object+json requires 1 row",
    });
  });
});

describe("a chain", () => {
  it("runs when awaited, and again each time", async () => {
    const { db, sent, state } = fakeDb();
    const query = db.from("projects").select("id").eq("name", "x");
    await Promise.resolve();
    expect(state.catalogReads).toBe(0);
    await query;
    await query;
    expect(sent).toHaveLength(2);
  });

  it("reports the first mistake in it, when awaited", async () => {
    const { db, sent } = fakeDb();
    const { error, status } = await db.from("projects").select("a;b").eq("c d", 1).limit(-0.5);
    expect(error).toEqual({ code: "PGRST100", message: '"a;b" is not a valid column name', details: null, hint: null });
    expect(status).toBe(400);
    expect(sent).toEqual([]);
  });

  it("rejects instead of answering after throwOnError(), with filters after it", async () => {
    const failing = () => fakeDb(new StatementError({ code: "P0001", message: "refused", details: "why", hint: "how" }, 400)).db;
    await expect(failing().from("projects").select("id").throwOnError().eq("id", 1).maybeSingle()).rejects.toMatchObject({
      name: "PostgrestError", message: "refused", code: "P0001", details: "why", hint: "how",
    });
    await expect(failing().rpc("version").throwOnError()).rejects.toBeInstanceOf(Error);
    expect((await failing().from("projects").select("id")).error).toEqual({ message: "refused", code: "P0001", details: "why", hint: "how" });
    expect((await fakeDb().db.from("projects").select("id").throwOnError()).error).toBeNull();
  });

  it("does not answer a defect in this driver as if the database had refused", async () => {
    await expect(fakeDb(new TypeError("a bug")).db.from("projects").select("id")).rejects.toThrow("a bug");
  });

  it("can be wrapped as documents.reviewPublication.ts wraps it", async () => {
    const { db } = fakeDb(missingColumn());
    const table = db.from("projects");
    const select = table.select.bind(table);
    table.select = ((...args: Parameters<typeof select>) => select(...args).throwOnError()) as typeof table.select;
    await expect(table.select("id").eq("id", 1)).rejects.toMatchObject({ code: "42703" });
  });

  const unsupported: [string, (db: any) => PromiseLike<{ error: any }>][] = [
    ["count: planned", (db) => db.from("projects").select("id", { count: "planned" })],
    ["an unknown select option", (db) => db.from("projects").select("id", { limit: 1 })],
    ["insert options", (db) => db.from("projects").insert({ id: 1 }, { count: "exact" })],
    ["defaultToNull", (db) => db.from("projects").upsert([{ id: 1 }], { defaultToNull: false })],
    ["update options", (db) => db.from("projects").update({ id: 1 }, { count: "exact" })],
    ["delete options", (db) => db.from("projects").delete({ count: "exact" })],
    ["rpc options", (db) => db.rpc("version", {}, { get: true })],
    ["order on a related table", (db) => db.from("projects").select("id").order("id", { referencedTable: "notes" })],
    ["limit on a related table", (db) => db.from("projects").select("id").limit(1, { referencedTable: "notes" })],
    ["range on a related table", (db) => db.from("projects").select("id").range(0, 1, { referencedTable: "notes" })],
    ["or() on a related table", (db) => db.from("projects").select("id").or("id.is.null", { referencedTable: "notes" })],
    ["a filter on an insert", (db) => db.from("projects").insert({ id: 1 }).eq("id", 1)],
    ["order on a write", (db) => db.from("projects").update({ id: 1 }).order("id")],
    ["limit on a delete", (db) => db.from("projects").delete().limit(1)],
    ["a filter on rpc()", (db) => db.rpc("claim", { p_limit: 1 }).eq("id", 1)],
    ["single() without select()", (db) => db.from("projects").insert({ id: 1 }).single()],
    ["select() twice", (db) => db.from("projects").delete().select("id").select("id")],
    ["a list to update()", (db) => db.from("projects").update([{ id: 1 }])],
    ["null rows", (db) => db.from("projects").insert([null])],
    ["a cycle", (db) => { const row: any = { id: 1 }; row.name = row; return db.from("projects").insert(row); }],
    ["positional arguments", (db) => db.rpc("version", [1])],
    ["a negative range", (db) => db.from("projects").select("id").range(-1, 5)],
    ["a fractional limit", (db) => db.from("projects").select("id").limit(1.5)],
  ];
  it.each(unsupported)("refuses %s rather than ignore it", async (_, chain) => {
    const { db, sent } = fakeDb();
    const { error } = await chain(db);
    expect(error?.code).toBe("PGRST100");
    expect(sent).toEqual([]);
  });
});

describe("the catalog", () => {
  it("is read once, by the first statement, however many run at once", async () => {
    const { db, state } = fakeDb();
    await Promise.all(Array.from({ length: 5 }, () => db.from("projects").select("id")));
    expect(state.catalogReads).toBe(1);
  });

  it("is read again for a name it does not have, and then at most once a second until it has it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { db, state } = fakeDb();
    const later = async () => (await db.from("later").select("id")).error?.code ?? "there";
    await db.from("projects").select("id");
    for (let index = 0; index < 20; index += 1) {
      expect(await later()).toBe("PGRST205");
      vi.setSystemTime(Date.now() + 100);
    }
    // Statements that miss all the time do not put it off.
    expect(state.catalogReads).toBe(3);
    state.catalog = catalogOf({ later: { columns: { id: "uuid" } } });
    vi.setSystemTime(Date.now() + 1_001);
    expect(await later()).toBe("there");
    expect(state.catalogReads).toBe(4);
    // The migration after that one is not made to wait for it.
    state.catalog = catalogOf({ latest: { columns: { id: "uuid" } } });
    expect((await db.from("latest").select("id")).error).toBeNull();
  });

  it("is read once for many statements that miss together", async () => {
    const { db, state } = fakeDb();
    await db.from("projects").select("id");
    await Promise.all(Array.from({ length: 5 }, () => db.from("later").select("id")));
    expect(state.catalogReads).toBe(2);
  });

  it("is read again after Postgres objects to what it said, but nothing is sent twice for the same reason", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { db, sent, state } = fakeDb(missingColumn(), missingColumn(), missingColumn());
    const read = async () => (await db.from("projects").select("id")).error?.code;
    expect(await read()).toBe("42703");
    expect(await read()).toBe("42703");
    expect({ reads: state.catalogReads, sent: sent.length }).toEqual({ reads: 2, sent: 2 });
    vi.setSystemTime(Date.now() + 1_001);
    expect(await read()).toBe("42703");
    expect({ reads: state.catalogReads, sent: sent.length }).toEqual({ reads: 3, sent: 3 });
    expect(await read()).toBeUndefined();
    expect(state.catalogReads).toBe(3);
  });

  const functionNow = (type: string, oid: string, many = false) => catalogOf({}, [], [
    { name: "resize", oid, arguments: [{ name: "p_to", type, optional: false }], returns: "scalar", many },
  ]);
  it.each<[string, ReturnType<typeof reply> | StatementError]>([
    ["has other arguments", new StatementError({ code: "42883", message: 'function "public"."resize"(integer) does not exist' }, 404)],
    ["has the same arguments", reply(0, null, { current: "f" })],
  ])("a function that was replaced and %s is called as it is now", async (_, answer) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { db, sent, state } = fakeDb(reply(1, "1", { current: "t" }), answer, reply(1, "[2]", { current: "t" }));
    state.catalog = functionNow("integer", "900");
    expect((await db.rpc("resize", { p_to: 1 })).data).toBe(1);
    vi.setSystemTime(Date.now() + 1_001);
    state.catalog = functionNow("bigint", "901", true);
    expect(await db.rpc("resize", { p_to: 1 })).toMatchObject({ data: [2], error: null });
    expect(sent.map(({ text }) => / = (\d+)::pg_catalog\.oid/.exec(text)?.[1])).toEqual(["900", "900", "901"]);
    expect(state.catalogReads).toBe(2);
  });

  it("does not wait to be read again when Postgres has shown that it is old", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { db, state } = fakeDb(reply(1, "1", { current: "t" }), reply(0, null, { current: "f" }), reply(1, "2", { current: "t" }));
    state.catalog = functionNow("integer", "900");
    expect((await db.rpc("resize", { p_to: 1 })).data).toBe(1);
    state.catalog = functionNow("integer", "901");
    expect((await db.rpc("resize", { p_to: 1 })).data).toBe(2);
  });

  it("is a minute old at most, for what Postgres would not object to", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { db, sent, state } = fakeDb();
    const keyed = (primaryKey: string[]) => catalogOf({ settings: { columns: { id: "uuid", name: "text" }, primaryKey } });
    state.catalog = keyed(["id"]);
    await db.from("settings").upsert({ id: 1, name: "x" });
    state.catalog = keyed(["name"]);
    vi.setSystemTime(Date.now() + 60_000);
    await db.from("settings").upsert({ id: 1, name: "x" });
    vi.setSystemTime(Date.now() + 1);
    await Promise.all([1, 2, 3].map((id) => db.from("settings").upsert({ id, name: "x" })));
    expect(sent.map(({ text }) => /ON CONFLICT \("(\w+)"\)/.exec(text)?.[1])).toEqual(["id", "id", "name", "name", "name"]);
    expect(state.catalogReads).toBe(2);
  });

  it("is not believed about a missing column until Postgres says so too", async () => {
    const { db, sent } = fakeDb(new StatementError({ code: "42703", message: "column projects.nmae does not exist", hint: 'Perhaps you meant to reference the column "projects.name".' }, 400));
    expect((await db.from("projects").update({ name: "x" }).eq("nmae", 1)).error).toMatchObject({ code: "42703", hint: expect.stringContaining("projects.name") });
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toMatch(/^EXPLAIN /);
  });

  it("is asked for again after it could not be read", async () => {
    const { db } = fakeDb();
    const broken = fakeDb();
    broken.state.catalog = null as never;
    await expect(broken.db.from("projects").select("id")).rejects.toThrow();
    broken.state.catalog = CATALOG;
    expect(await broken.db.from("projects").select("id")).toEqual(await db.from("projects").select("id"));
  });
});

describe("a signed-in user's request (DB_ACCESS_MODE=user)", () => {
  const identity = { scheme: "session", credential: "sealed-token" } as const;

  it("sends the caller's credential with every statement, and what PostgREST would call it", async () => {
    const { as, sent } = fakeDb(
      reply(1, '[{"id":1}]'), reply(1, null), reply(1, null), reply(1, null), reply(1, null),
      { body: "7", current: "t" },
    );
    const db = as(identity);
    await db.from("projects").select("id");
    await db.from("projects").insert({ name: "x" });
    await db.from("projects").upsert({ id: "1", name: "x" });
    await db.from("projects").update({ name: "y" }).eq("id", "1");
    await db.from("projects").delete().eq("id", "1");
    await db.rpc("version");
    expect(sent.map(({ via, acting }) => [via, acting])).toEqual([
      ["read", { ...identity, method: "GET", path: "/projects" }],
      ["query", { ...identity, method: "POST", path: "/projects" }],
      ["query", { ...identity, method: "POST", path: "/projects" }],
      ["query", { ...identity, method: "PATCH", path: "/projects" }],
      ["query", { ...identity, method: "DELETE", path: "/projects" }],
      ["query", { ...identity, method: "POST", path: "/rpc/version" }],
    ]);
    // The credential is the database's to look up: no statement carries it.
    expect(sent.some(({ text, values }) => text.includes("sealed-token") || values.includes("sealed-token"))).toBe(false);
  });

  it("keeps one user's handle from another's, and from the backend's own", async () => {
    const { db, as, sent } = fakeDb();
    const other = { scheme: "jwt", credential: "a.b.c" } as const;
    await Promise.all([as(identity).from("projects").select("id"), as(other).from("projects").select("id"), db.from("projects").select("id")]);
    expect(sent.map(({ acting }) => acting?.credential)).toEqual(["sealed-token", "a.b.c", undefined]);
  });

  it("asks as the user even to explain a column that is not there", async () => {
    const { as, sent } = fakeDb();
    const answer = await as(identity).from("projects").select("nope");
    expect(answer.error?.code).toBe("42703");
    expect(sent.map(({ text }) => text.slice(0, 7))).toEqual(["EXPLAIN"]);
    expect(sent.every(({ acting }) => acting?.credential === "sealed-token")).toBe(true);
  });
});
