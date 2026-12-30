import { expect, it, describe } from "vitest";
import { openPostgresDb } from "../index";
import { DATA_LOGIN } from "../dataLogin";
import { comparison, type Operation } from "./stack/compare";
import { email, id } from "./stack/seed";
import { describeStack } from "./stack/stack";

/**
 * The same builder calls through supabase-js and through the direct driver,
 * each on its own copy of one database (./stack/stack.ts). What is expected is
 * whatever PostgREST answers; the literals here only make sure a case tests
 * what its name says. Answers the two drivers give differently on purpose are
 * in differences.pgdirect.test.ts.
 */
const user = (row: number) => id("users", row);
const org = (row: number) => id("organizations", row);

describeStack("the direct driver answers as supabase-js does", () => {
  const both = comparison();

  /** A row of public.zz_types with every type filled. */
  const everyType = {
    id: 1,
    ts: "2026-01-02T03:04:05.123456+02:00",
    plain: "2026-01-02 03:04:05.1",
    d: "2026-02-28",
    t: "03:04:05.5",
    tz: "03:04:05+02",
    n: 12345678901234.56789,
    n2: "1.10",
    f8: 0.1,
    f4: 1.5,
    raw: "\\x00ff",
    j: { b: 1, a: [1, 2] },
    jb: { b: 1, a: [1, 2, null], "ké": "漢" },
    ta: ["a", 'b"', "c,d", "e\\f", "", "NULL", "{}"],
    ia: [3, 1, 2],
    ua: [user(1), user(2)],
    ja: [{ a: 1 }, [2], "three"],
    span: "1 day 02:03:04",
    big: "9223372036854775807",
    flag: true,
    u: user(1),
    padded: "ab",
    short: "abcde",
    period: "[1,5)",
  };

  describe("writes", () => {
    const TYPES = ["zz_types"];
    it.each<[string, Operation]>([
      ["one row, returned whole", (db) => db.from("zz_types").insert(everyType).select("*").single()],
      ["a row with an explicit null for a column with a default", (db) =>
        db.from("zz_types").insert({ id: 2, ts: null, jb: null }).select("id, ts, jb, filled")],
      ["a row whose undefined key is left out, so its default applies", (db) =>
        db.from("zz_types").insert({ id: 3, filled: undefined }).select("id, filled").single()],
      ["a row without asking for it back", (db) => db.from("zz_types").insert({ id: 4, short: "four" })],
      ["a list of rows with the same keys", (db) =>
        db.from("zz_types").insert([{ id: 5, short: "five" }, { id: 6, short: "six" }]).select("id, short")],
      ["a list with one row", (db) => db.from("zz_types").insert([{ id: 7 }]).select("id, filled").single()],
      ["an empty list", (db) => db.from("zz_types").insert([])],
      ["an empty list, returned", (db) => db.from("zz_types").insert([]).select("id")],
      ["an empty list, for a table that needs a value", (db) => db.from("projects").insert([]).select("*")],
      ["JSON scalars and arrays into jsonb", (db) =>
        db.from("zz_types").insert([{ id: 10, jb: "text" }, { id: 11, jb: 5 }, { id: 12, jb: false }, { id: 13, jb: [] }, { id: 14, jb: [[1], { a: 1 }] }])
          .select("id, jb")],
      ["dates as JavaScript writes them", (db) =>
        db.from("zz_types").insert({ id: 15, ts: new Date("2026-03-04T05:06:07.089Z") as any, d: "2026-03-04T23:00:00Z" }).select("id, ts, d")],
      ["numbers as text and text as numbers", (db) =>
        db.from("zz_types").insert({ id: "16", short: 12, big: 3, flag: "true", n: "1e3" }).select("id, short, big, flag, n")],
      ["a row with only defaults", (db) => db.from("zz_parent").insert({ id: 1 }).select("*")],
      ["bigints, exactly, wherever they are", (db) =>
        db.from("zz_types").insert({ id: 18n, big: 9223372036854775807n, n: 123456789012345678901234567890n, jb: { deep: [9007199254740993n] }, ta: [1n] })
          .select("id, big, n, jb, ta")],
      ["a bigint in a list of rows", (db) => db.from("zz_types").insert([{ id: 19, big: -9007199254740993n }, { id: 20, big: null }])],
      ["awkward text", (db) =>
        db.from("zz_types").insert({ id: 17, filled: `'; drop table zz_types; -- "$1" \\ \n\t \u2028 😀` }).select("filled")],
      ["an enum", (db) => db.from("zz_parent").insert([{ id: 2, name: "two", mood: "calm" }, { id: 3, name: "three", mood: "cross" }]).select("*")],
    ])("insert: %s", async (_, operation) => {
      await both.ok(operation, [...TYPES, "zz_parent"]);
    });

    it.each<[string, number, Operation]>([
      ["one", 1, (db) => db.from("zz_defaults_only").insert({}).select("*").single()],
      ["one in a list", 1, (db) => db.from("zz_defaults_only").insert([{}]).select("*").single()],
      ["two", 2, (db) => db.from("zz_defaults_only").insert([{}, {}]).select("*")],
      ["three, not returned", 3, (db) => db.from("zz_defaults_only").insert([{}, { label: undefined }, {}])],
    ])("insert: a row for each empty object: %s", async (_, added, operation) => {
      const rows = async () => (await both.stack.owners.direct.query("select from public.zz_defaults_only")).rowCount as number;
      const before = await rows();
      await both.ok(operation, ["zz_defaults_only"]);
      expect((await rows()) - before).toBe(added);
    });

    it("insert: an empty list is refused like any other", async () => {
      await both.refused("42703", (db) => db.from("zz_types").insert([]).select("nope"));
      await both.refused("42501", (db) => db.from("schema_migrations").insert([]));
      await both.refused("PGRST205", (db) => db.from("zz_missing").insert([]));
      await both.refused("PGRST116", (db) => db.from("zz_types").insert([]).select("id").single());
    });

    it("insert: undoes several empty objects when one row was asked for", async () => {
      const refused = await both.refused("PGRST116", (db) => db.from("zz_defaults_only").insert([{}, {}]).select("*").single(), ["zz_defaults_only"]);
      expect(refused.error?.details).toBe("The result contains 2 rows");
    });

    it("insert: keys only some rows have are null in the others, not the default", async () => {
      const { data } = await both.ok(
        (db) => db.from("zz_child").insert([{ id: 1, note: "x" }, { id: 2, parent_id: 1 }]).select("*"),
        ["zz_child"],
      );
      expect(data).toEqual([{ id: 1, parent_id: null, note: "x" }, { id: 2, parent_id: 1, note: null }]);
      await both.refused(
        "23502",
        (db) => db.from("zz_types").insert([{ id: 30, filled: "x" }, { id: 31 }]).select("id"),
        TYPES,
      );
      await both.refused("23502", (db) => db.from("zz_types").insert([{ id: 30, filled: undefined }]), TYPES);
    });

    it.each<[string, Operation]>([
      ["without returning", (db) => db.from("zz_types").update({ short: "up" }).eq("id", 5)],
      ["returning the rows", (db) => db.from("zz_types").update({ short: "up", jb: { a: 1 }, ta: ["x"] }).in("id", [5, 6]).select("id, short, jb, ta")],
      ["matching nothing", (db) => db.from("zz_types").update({ short: "up" }).eq("id", 999)],
      ["matching nothing, returned", (db) => db.from("zz_types").update({ short: "up" }).eq("id", 999).select("*")],
      ["one row", (db) => db.from("zz_types").update({ short: null }).eq("id", 5).select("id, short").single()],
      ["perhaps one row", (db) => db.from("zz_types").update({ short: "x" }).eq("id", 999).select("id").maybeSingle()],
      ["an undefined key", (db) => db.from("zz_types").update({ short: "keep", filled: undefined }).eq("id", 5).select("short, filled")],
      ["no values", (db) => db.from("zz_types").update({}).eq("id", 5)],
      ["only undefined values, returned", (db) => db.from("zz_types").update({ short: undefined }).eq("id", 5).select("id")],
      ["no values, perhaps one row", (db) => db.from("zz_types").update({}).eq("id", 5).select("id").maybeSingle()],
      ["no values, and no filter either", (db) => db.from("zz_types").update({}).select("*")],
      ["a jsonb null", (db) => db.from("zz_types").update({ jb: null }).eq("id", 5).select("jb")],
      ["a key column", (db) => db.from("zz_types").update({ id: 50 }).eq("id", 5).select("id, doubled")],
    ])("update: %s", async (_, operation) => {
      await both.ok(operation, TYPES);
    });

    it("update: no values, refused as PostgREST refuses it", async () => {
      const none = await both.refused("PGRST116", (db) => db.from("zz_types").update({}).eq("id", 5).select("id").single(), TYPES);
      expect(none.error?.details).toBe("The result contains 0 rows");
      await both.refused("PGRST205", (db) => db.from("zz_missing").update({}).eq("id", 5));
      await both.refused("42703", (db) => db.from("zz_types").update({}).eq("id", 5).select("nope"));
      await both.refused("42501", (db) => db.from("schema_migrations").update({}).eq("filename", "x").select("filename"));
    });
    it.each<[string, Operation]>([
      ["a filter on a column that is not there", (db) => db.from("zz_types").update({}).eq("nope", 5).select("id")],
      ["a filter that does not fit its column", (db) => db.from("zz_types").update({}).eq("id", "x").select("id")],
      ["a table it may not touch, nothing returned", (db) => db.from("schema_migrations").update({}).eq("filename", "x")],
    ])("update: no values, with %s", async (_, operation) => {
      await both.same(operation, TYPES);
    });

    it.each<[string, Operation, number]>([
      ["merges over a conflict", (db) => db.from("zz_types").upsert({ id: 6, short: "again" }, { onConflict: "id" }).select("id, short"), 200],
      ["inserts when there is none", (db) => db.from("zz_types").upsert({ id: 60, short: "new" }, { onConflict: "id" }).select("id, short"), 201],
      ["both at once", (db) => db.from("zz_types").upsert([{ id: 6, short: "a" }, { id: 61, short: "b" }], { onConflict: "id" }).select("id, short"), 201],
      ["uses the primary key when no target is named", (db) => db.from("zz_types").upsert({ id: 6, short: "pk" }), 200],
      ["leaves the row alone when asked", (db) =>
        db.from("zz_types").upsert({ id: 6, short: "no" }, { onConflict: "id", ignoreDuplicates: true }).select("id"), 201],
      ["one row", (db) => db.from("zz_types").upsert({ id: 6, short: "one" }).select("id, short").single(), 200],
      ["an empty list", (db) => db.from("zz_types").upsert([], { onConflict: "id" }), 200],
      ["an ignored empty list", (db) => db.from("zz_types").upsert([], { onConflict: "id", ignoreDuplicates: true }).select("id"), 201],
      ["several target columns", (db) =>
        db.from("word_documents").upsert(
          { user_id: user(1), client_document_id: id("client_document_id", 1), updated_at: "2026-04-01T00:00:00Z" },
          { onConflict: "user_id,client_document_id" },
        ).select("*"), 200],
      ["a target spelled with spaces", (db) =>
        db.from("zz_types").upsert({ id: 6, short: "sp" }, { onConflict: " id " }).select("id, short"), 200],
    ])("upsert: %s", async (_, operation, status) => {
      const answer = await both.ok(operation, [...TYPES, "word_documents"]);
      expect(answer.status).toBe(status);
    });

    it("upsert: refuses the same row twice, and an unsuitable target", async () => {
      await both.refused("21000", (db) => db.from("zz_types").upsert([{ id: 6 }, { id: 6 }], { onConflict: "id" }), TYPES);
      await both.refused("42P10", (db) => db.from("zz_types").upsert({ id: 6 }, { onConflict: "short" }));
      await both.refused("42703", (db) => db.from("zz_types").upsert({ id: 6 }, { onConflict: "nope" }));
    });

    it.each<[string, Operation]>([
      ["without returning", (db) => db.from("zz_types").delete().eq("id", 60)],
      ["returning the rows", (db) => db.from("zz_types").delete().eq("id", 61).select("id, short")],
      ["one row", (db) => db.from("zz_types").delete().eq("id", 16).select("id").single()],
      ["matching nothing", (db) => db.from("zz_types").delete().eq("id", 999).select("id")],
      ["by alternatives", (db) => db.from("zz_types").delete().or("id.eq.15,short.eq.nobody").select("id")],
    ])("delete: %s", async (_, operation) => {
      await both.ok(operation, TYPES);
    });

    it("undoes a write whose single() does not get one row, and keeps maybeSingle()'s", async () => {
      const none = await both.refused("PGRST116", (db) => db.from("zz_types").update({ short: "x" }).eq("id", 999).select("id").single(), TYPES);
      expect(none.status).toBe(406);
      await both.refused("PGRST116", (db) => db.from("zz_types").update({ short: "undo" }).in("id", [6, 10]).select("id").single(), TYPES);
      await both.refused("PGRST116", (db) => db.from("zz_types").insert([{ id: 70 }, { id: 71 }]).select("id").single(), TYPES);
      await both.refused("PGRST116", (db) => db.from("zz_types").delete().in("id", [6, 10]).select("id").single(), TYPES);
      const { data: kept } = await both.stack.direct.from("zz_types").select("id, short").in("id", [6, 10, 70, 71]).order("id");
      expect((kept as { id: number }[]).map((row) => row.id)).toEqual([6, 10]);
      await both.refused("PGRST116", (db) => db.from("zz_types").update({ short: "stays" }).in("id", [6, 10]).select("id").maybeSingle(), TYPES);
      const { data: stayed } = await both.stack.direct.from("zz_types").select("short").eq("id", 6).single();
      expect(stayed).toEqual({ short: "stays" });
    });

    it("runs the triggers behind a real write", async () => {
      const tables = ["projects", "memory_files", "documents", "document_versions", "db_jobs", "user_profiles"];
      await both.ok((db) =>
        db.from("projects").insert({ id: id("projects", 9), user_id: user(1), name: "Nine", org_id: org(1) }).select("*").single(), tables);
      await both.ok((db) => db.from("projects").update({ name: "Nine again" }).eq("id", id("projects", 9)).select("*").single(), tables);
      await both.ok((db) => db.from("documents").insert({ id: id("documents", 9), user_id: user(1), project_id: id("projects", 9) }).select("*").single(), tables);
      await both.ok((db) => db.from("projects").delete().eq("id", id("projects", 9)), tables);
    });
  });

  describe("filters", () => {
    const profile = (operation: (query: ReturnType<ReturnType<Parameters<Operation>[0]["from"]>["select"]>) => any): Operation =>
      (db) => operation(db.from("user_profiles").select("user_id, email, onboarding_version, dark_mode, password_set_at"));
    it.each<[string, Operation, number]>([
      ["eq on text", profile((q) => q.eq("email", email(1))), 1],
      ["eq on uuid", profile((q) => q.eq("user_id", user(2))), 1],
      ["eq on a number, as text and as a number", profile((q) => q.eq("onboarding_version", "1").eq("onboarding_version", 1)), 1],
      ["eq on boolean", profile((q) => q.eq("dark_mode", true)), 2],
      ["eq on text with a NUL character", profile((q) => q.eq("email", "\0@example.com")), 0],
      ["ilike with a NUL character", profile((q) => q.ilike("email", "%zz\0%")), 0],
      ["neq", profile((q) => q.neq("email", email(1))), 1],
      ["gt", profile((q) => q.gt("onboarding_version", 1)), 1],
      ["gte", profile((q) => q.gte("onboarding_version", 1)), 2],
      ["lt", profile((q) => q.lt("onboarding_version", 2)), 1],
      ["lte", profile((q) => q.lte("onboarding_version", 2)), 2],
      ["ilike", profile((q) => q.ilike("email", "USER%@example.TEST")), 2],
      ["ilike with PostgREST's wildcard", profile((q) => q.ilike("email", "*1@*")), 1],
      ["ilike with an escaped wildcard", profile((q) => q.ilike("email", "user\\%@example.test")), 0],
      ["is null", profile((q) => q.is("password_set_at", null)), 0],
      ["is true", profile((q) => q.is("dark_mode", true)), 2],
      ["is false", profile((q) => q.is("dark_mode", false)), 0],
      ["in", profile((q) => q.in("user_id", [user(1), user(2), user(1)])), 2],
      ["eq on a bigint", (db) => db.from("db_jobs").select("id").eq("max_attempts", 1n), 1],
      ["in with bigints", (db) => db.from("db_jobs").select("id").in("max_attempts", [1n, 2n]), 2],
      ["in with numbers", profile((q) => q.in("onboarding_version", [1, 7])), 1],
      ["in with nothing", profile((q) => q.in("user_id", [])), 0],
      ["in with only an empty id", profile((q) => q.in("user_id", [""])), 0],
      ["in with only empty strings", profile((q) => q.in("email", ["", ""])), 0],
      ["in with an empty string among others", profile((q) => q.in("email", ["", email(1)])), 1],
      ["in with a NUL character", profile((q) => q.in("email", ["zz\0", email(1)])), 1],
      ["in with commas and brackets", profile((q) => q.in("email", ["a,b", "(c)", email(1), "{d}"])), 1],
      ["not is null", profile((q) => q.not("password_set_at", "is", null)), 2],
      ["not eq", profile((q) => q.not("email", "eq", email(1))), 1],
      ["filter eq", profile((q) => q.filter("email", "eq", email(2))), 1],
      ["filter is null", profile((q) => q.filter("password_set_at", "is", "null")), 0],
      ["filter is null, given null", profile((q) => q.filter("password_set_at", "is", null)), 0],
      ["several at once", profile((q) => q.eq("dark_mode", true).gt("onboarding_version", 0).neq("email", "x")), 2],
      ["text that looks like SQL", profile((q) => q.eq("email", "' or 1=1 --")), 0],
      ["text that looks like a filter", profile((q) => q.eq("email", "a.b,c)(\"\\*&x=y%20+")), 0],
      ["alternatives", (db) => db.from("user_api_keys").select("id").or("last_used_at.is.null,last_used_at.lt.2026-01-03T00:00:00.000Z"), 1],
      ["alternatives with an offset in the value", (db) =>
        db.from("user_api_keys").select("id").or("last_used_at.is.null,last_used_at.lt.2026-01-03T01:00:00+00:00"), 2],
      ["alternatives beside other filters", (db) =>
        db.from("documents").select("id").or("library_kind.eq.file,library_kind.is.null").eq("user_id", user(1)), 1],
      ["two sets of alternatives", (db) =>
        db.from("documents").select("id").or("library_kind.eq.file,library_kind.is.null").or(`user_id.eq.${user(1)},user_id.eq.${user(2)}`), 1],
      ["a quoted alternative", (db) => db.from("user_profiles").select("id").or(`email.eq."a,b(c)\\"d",email.eq."${email(1)}"`), 1],
      ["a JSON path", (db) => db.from("db_jobs").select("id").eq("payload->>userId", user(1)), 1],
      ["a deep JSON path", (db) => db.from("db_jobs").select("id").filter("payload->base->>userId", "eq", user(2)), 1],
      ["a JSON path that is not there", (db) => db.from("db_jobs").select("id").filter("payload->nope->>userId", "eq", user(2)), 0],
      ["in over a JSON path", (db) =>
        db.from("db_jobs").select("id, payload").in("payload->>versionId", [id("document_versions", 1), id("document_versions", 2)]), 2],
      ["is null on a JSON path", (db) => db.from("db_jobs").select("id").is("payload->>userId", null), 0],
      ["eq on jsonb", (db) => db.from("tabular_reviews").select("id").eq("document_ids", JSON.stringify([id("documents", 1)])), 1],
      ["eq on an array, spelled for Postgres", (db) => db.from("skills").select("id").eq("jurisdictions", "{x}"), 0],
    ])("%s", async (_, operation, rows) => {
      const { data } = await both.ok(operation);
      expect((data as unknown[]).length).toBe(rows);
    });

    it.each<[string, string, Operation]>([
      ["eq null on uuid", "22P02", (db) => db.from("projects").select("id").eq("id", null)],
      ["eq undefined on uuid", "22P02", (db) => db.from("projects").select("id").eq("id", undefined)],
      ["a word for a number", "22P02", (db) => db.from("user_profiles").select("id").eq("onboarding_version", "one")],
      ["a word in a list of ids", "22P02", (db) => db.from("projects").select("id").in("id", [user(1), "x"])],
      ["an empty id in a list of ids", "22P02", (db) => db.from("projects").select("id").in("id", [user(1), ""])],
      ["null in a list of ids", "22P02", (db) => db.from("projects").select("id").in("id", [null])],
      ["a word for a time", "22007", (db) => db.from("projects").select("id").lt("created_at", "soon")],
      ["is true on text", "42804", (db) => db.from("projects").select("id").is("name", true)],
      ["ilike on uuid", "42883", (db) => db.from("projects").select("id").ilike("id", "x")],
    ])("refuses %s", async (_, code, operation) => {
      await both.refused(code, operation);
    });
  });

  describe("order, pages and counts", () => {
    it("starts with twelve rows", async () => {
      await both.ok((db) =>
        db.from("zz_types").insert(
          Array.from({ length: 12 }, (_, index) => ({
            id: 200 + index,
            u: user(3),
            filled: `Row ${index}`,
            short: index % 3 === 0 ? null : `s${index % 3}`,
            big: index,
          })),
        ), ["zz_types"]);
    });
    const page = (db: Parameters<Operation>[0], options?: { count?: "exact"; head?: boolean }) =>
      db.from("zz_types").select("id, filled, short", options).eq("u", user(3));
    it.each<[string, Operation, { count?: number; status: number }]>([
      ["ascending by default", (db) => page(db).order("filled"), { status: 200 }],
      ["descending", (db) => page(db).order("big", { ascending: false }), { status: 200 }],
      ["nulls last by default", (db) => page(db).order("short").order("big"), { status: 200 }],
      ["nulls first when descending", (db) => page(db).order("short", { ascending: false }).order("big"), { status: 200 }],
      ["nulls where asked", (db) => page(db).order("short", { ascending: false, nullsFirst: false }).order("big"), { status: 200 }],
      ["nulls first when asked", (db) => page(db).order("short", { ascending: true, nullsFirst: true }).order("big"), { status: 200 }],
      ["limit", (db) => page(db).order("big").limit(3), { status: 200 }],
      ["limit 0", (db) => page(db).limit(0), { status: 200 }],
      ["the last limit wins", (db) => page(db).order("big").limit(1).limit(2), { status: 200 }],
      ["range", (db) => page(db).order("big").range(4, 6), { status: 200 }],
      ["range past the end", (db) => page(db).order("big").range(40, 60), { status: 200 }],
      ["range then limit", (db) => page(db).order("big").range(4, 10).limit(2), { status: 200 }],
      ["count", (db) => page(db, { count: "exact" }), { count: 12, status: 200 }],
      ["count beside a page", (db) => page(db, { count: "exact" }).order("big").range(3, 5), { count: 12, status: 206 }],
      ["count beside the last page", (db) => page(db, { count: "exact" }).order("big").range(10, 19), { count: 12, status: 206 }],
      ["count beside an empty page", (db) => page(db, { count: "exact" }).range(12, 20), { count: 12, status: 206 }],
      ["count beside a page that holds everything", (db) => page(db, { count: "exact" }).order("big").range(0, 99), { count: 12, status: 200 }],
      ["count without rows", (db) => page(db, { count: "exact", head: true }), { count: 12, status: 200 }],
      ["count without rows, limited", (db) => page(db, { count: "exact", head: true }).limit(2), { count: 12, status: 206 }],
      ["count of nothing", (db) => page(db, { count: "exact", head: true }).eq("filled", "nobody"), { count: 0, status: 200 }],
      ["head without a count", (db) => page(db, { head: true }), { status: 200 }],
      ["count with one row", (db) => page(db, { count: "exact" }).eq("big", 3).single(), { count: 1, status: 200 }],
      ["count with no row", (db) => page(db, { count: "exact" }).eq("big", 300).maybeSingle(), { count: 0, status: 200 }],
      ["the audit log's query", (db) =>
        db.from("audit_events").select("id, action, title, created_at", { count: "exact" }).ilike("title", "%title%")
          .gte("created_at", "2026-01-01").lte("created_at", "2026-01-31T23:59:59.999Z")
          .order("title", { ascending: false, nullsFirst: false }).order("id", { ascending: true, nullsFirst: false }).range(0, 0), { count: 2, status: 206 }],
    ])("%s", async (_, operation, { count = null, status }) => {
      const answer = await both.ok(operation);
      expect({ count: answer.count, status: answer.status }).toEqual({ count, status });
    });

    it("refuses a page that cannot exist", async () => {
      const beyond = await both.refused("PGRST103", (db) => page(db, { count: "exact" }).range(13, 20));
      expect(beyond.status).toBe(416);
      await both.refused("PGRST103", (db) => page(db).limit(-1));
      await both.refused("PGRST103", (db) => page(db).range(5, 1));
      await both.refused("PGRST103", (db) => page(db).range(5, 4));
    });

    it("returns one row, none, or a refusal", async () => {
      await both.ok((db) => page(db).eq("big", 3).single());
      await both.ok((db) => page(db).eq("big", 3).maybeSingle());
      await both.ok((db) => page(db).eq("big", 300).maybeSingle());
      await both.ok((db) => page(db).order("big").limit(1).single());
      await both.ok((db) => page(db).order("big").limit(1).maybeSingle());
      const none = await both.refused("PGRST116", (db) => page(db).eq("big", 300).single());
      expect(none.error?.details).toBe("The result contains 0 rows");
      const several = await both.refused("PGRST116", (db) => page(db).single());
      expect(several.error?.details).toBe("The result contains 12 rows");
      await both.refused("PGRST116", (db) => page(db).maybeSingle());
      await both.refused("PGRST116", (db) => page(db, { count: "exact" }).maybeSingle());
    });
  });

  describe("embedded relations", () => {
    it("leaves out a member of a deleted organization", async () => {
      // The question lib/access.ts asks before letting anyone act for an organization.
      const role = (orgId: string, userId: string): Operation => (db) =>
        db.from("org_members").select("role, organizations!inner(id)").is("organizations.deleted_at", null)
          .eq("org_id", orgId).eq("user_id", userId).maybeSingle();
      expect((await both.ok(role(org(1), user(1)))).data).toEqual({ role: "owner", organizations: { id: org(1) } });
      expect((await both.ok(role(org(3), user(1)))).data).toBeNull();
      expect((await both.ok(role(org(2), user(1)))).data).toBeNull();
      const { data } = await both.ok((db) =>
        db.from("org_members").select("org_id, role, organizations!inner(id)").is("organizations.deleted_at", null).eq("user_id", user(1)));
      expect(data).toEqual([{ org_id: org(1), role: "owner", organizations: { id: org(1) } }]);
      await both.ok((db) => db.from("org_members").select("org_id").eq("user_id", user(1)).order("org_id"));
    });

    it("finds the deleted ones when asked for them", async () => {
      const { data } = await both.ok((db) =>
        db.from("org_members").select("organizations!inner(id, name, deleted_at, purge_after)").eq("user_id", user(1)).eq("role", "owner")
          .not("organizations.deleted_at", "is", null).gt("organizations.purge_after", "2026-06-01T00:00:00.000Z"));
      expect(data).toHaveLength(1);
      const later = await both.ok((db) =>
        db.from("org_members").select("organizations!inner(id)").not("organizations.deleted_at", "is", null)
          .gt("organizations.purge_after", "2199-01-01T00:00:00.000Z"));
      expect(later.data).toEqual([]);
    });

    it("follows a deletion and a restore", async () => {
      const members: Operation = (db) => db.from("org_members").select("id, organizations!inner(id)").is("organizations.deleted_at", null).order("id");
      const before = (await both.ok(members)).data as unknown[];
      await both.ok((db) => db.from("organizations").update({ deleted_at: "2026-03-01T00:00:00Z", purge_after: "2099-01-01T00:00:00Z" }).eq("id", org(1)));
      expect(((await both.ok(members)).data as unknown[]).length).toBeLessThan(before.length);
      await both.ok((db) => db.from("organizations").update({ deleted_at: null, purge_after: null }).eq("id", org(1)));
      expect((await both.ok(members)).data).toEqual(before);
    });

    it("returns connector tools to the connector's owner only, in the workspace they are in", async () => {
      const COLUMNS = "openai_tool_name, tool_name, title, description, input_schema, annotations, requires_confirmation, enabled, user_mcp_connectors!inner(id, user_id, org_id, name, enabled, read_only)";
      const tools = (columns: string, owner: string, orgId: string | null): Operation => (db) =>
        db.from("user_mcp_connector_tools").select(columns).eq("enabled", true).eq("user_mcp_connectors.user_id", owner)
          .filter("user_mcp_connectors.org_id", orgId === null ? "is" : "eq", orgId === null ? "null" : orgId)
          .eq("user_mcp_connectors.enabled", true);
      for (const columns of [COLUMNS, "*, user_mcp_connectors!inner(*)"]) {
        for (const owner of [1, 2]) {
          const { data } = await both.ok(tools(columns, user(owner), org(owner)));
          expect((data as { user_mcp_connectors: { user_id: string } }[]).map((row) => row.user_mcp_connectors.user_id)).toEqual([user(owner)]);
        }
        expect((await both.ok(tools(columns, user(1), org(2)))).data).toEqual([]);
        expect((await both.ok(tools(columns, user(1), null))).data).toEqual([]);
      }
      await both.ok((db) => db.from("user_mcp_connectors").update({ enabled: false }).eq("id", id("user_mcp_connectors", 1)));
      expect((await both.ok(tools(COLUMNS, user(1), org(1)))).data).toEqual([]);
      await both.ok((db) => db.from("user_mcp_connectors").update({ enabled: true, org_id: null }).eq("id", id("user_mcp_connectors", 1)));
      expect((await both.ok(tools(COLUMNS, user(1), null))).data).toHaveLength(1);
    });

    it("embeds a one-to-one relation as an object, or null", async () => {
      const { data } = await both.ok((db) =>
        db.from("document_versions").select(
          "text_revision, document_version_texts(extractor_version, source_revision, status, text_content, textless_page_count)",
        ).eq("id", id("document_versions", 1)).maybeSingle());
      expect(data).toMatchObject({ document_version_texts: { status: "ready" } });
      await both.ok((db) => db.from("document_version_texts").delete().eq("version_id", id("document_versions", 1)));
      const without = await both.ok((db) =>
        db.from("document_versions").select("id, document_version_texts(status)").eq("id", id("document_versions", 1)).single());
      expect(without.data).toEqual({ id: id("document_versions", 1), document_version_texts: null });
    });

    it("embeds a list, empty where nothing matches", async () => {
      await both.ok((db) => db.from("zz_child").insert([{ id: 20, parent_id: 2, note: "b" }, { id: 21, parent_id: 2, note: null }]));
      const lists = await both.ok((db) => db.from("zz_parent").select("id, zz_child(id, note)").order("id"));
      expect(lists.data).toEqual([
        { id: 1, zz_child: [{ id: 2, note: null }] },
        { id: 2, zz_child: [{ id: 20, note: "b" }, { id: 21, note: null }] },
        { id: 3, zz_child: [] },
      ]);
      await both.ok((db) => db.from("zz_parent").select("id, zz_child(*)").eq("zz_child.note", "b").order("id"));
      expect((await both.ok((db) => db.from("zz_parent").select("id, zz_child!inner(*)").eq("zz_child.note", "b").order("id"))).data).toHaveLength(1);
      await both.ok((db) => db.from("zz_child").select("id, zz_parent(*)").order("id"));
      await both.ok((db) => db.from("zz_child").select("id, zz_parent!inner(name)", { count: "exact" }).order("id").range(0, 0));
    });

    it("refuses a relation it cannot place", async () => {
      await both.refused("PGRST200", (db) => db.from("projects").select("id, mike_skills(id)"));
      await both.refused("PGRST200", (db) => db.from("projects").select("id, nope(id)"));
      await both.refused("PGRST108", (db) => db.from("org_members").select("id").is("organizations.deleted_at", null));
      await both.refused("42703", (db) => db.from("org_members").select("id, organizations!inner(nope)"));
      await both.refused("42703", (db) => db.from("org_members").select("id, organizations!inner(id)").eq("organizations.nope", 1));
    });
  });

  describe("refusals", () => {
    it.each<[string, string, number, Operation]>([
      ["a column that is not there, selected", "42703", 400, (db) => db.from("organizations").select("id, nope")],
      ["a misspelt column", "42703", 400, (db) => db.from("organizations").select("nmae")],
      ["a column that is not there, filtered", "42703", 400, (db) => db.from("organizations").select("id").eq("nope", 1)],
      ["a column that is not there, ordered", "42703", 400, (db) => db.from("organizations").select("id").order("nope")],
      ["a column that is not there, among alternatives", "42703", 400, (db) => db.from("organizations").select("id").or("nope.is.null,id.is.null")],
      ["a column that is not there, inserted", "PGRST204", 400, (db) => db.from("organizations").insert({ name: "x", nope: 1 })],
      ["a column that is not there, updated", "PGRST204", 400, (db) => db.from("organizations").update({ nope: 1 }).eq("id", org(1))],
      ["the first of several", "PGRST204", 400, (db) => db.from("organizations").insert([{ zeta: 1 }, { alpha: 1, name: "x" }])],
      ["a column that is not there, returned", "42703", 400, (db) => db.from("organizations").update({ name: "x" }).eq("id", org(1)).select("nope")],
      ["a unique key", "23505", 409, (db) => db.from("user_profiles").insert({ user_id: user(1) })],
      ["a missing parent", "23503", 409, (db) => db.from("chats").insert({ user_id: user(1), project_id: user(1), title: "x" })],
      ["a check", "23514", 400, (db) => db.from("projects").insert({ user_id: user(1), name: "x", visibility: "public" })],
      ["a check with an awkward value", "23514", 400, (db) => db.from("chats").insert({ user_id: user(1), title: `"'\\`, reasoning_level: "ultra" })],
      ["a missing value", "23502", 400, (db) => db.from("projects").insert({ user_id: user(1) })],
      ["text for a uuid", "22P02", 400, (db) => db.from("projects").insert({ user_id: "me", name: "x" })],
      ["an object for an array", "22P02", 400, (db) => db.from("user_profiles").update({ practice_areas: { a: 1 } }).eq("user_id", user(1))],
      ["text too long for its column", "22001", 400, (db) => db.from("zz_types").insert({ id: 900, short: "too long" })],
      ["a number too large", "22003", 400, (db) => db.from("zz_types").insert({ id: "99999999999" })],
      ["a computed column", "428C9", 400, (db) => db.from("zz_types").insert({ id: 901, doubled: 5 })],
      ["the migration ledger", "42501", 403, (db) => db.from("schema_migrations").select("filename")],
      ["a write to a view", "55000", 500, (db) => db.from("active_org_members").upsert({ id: org(1) }, { onConflict: "id" })],
    ])("%s", async (_, code, status, operation) => {
      const answer = await both.refused(code, operation, ["organizations", "projects", "chats"]);
      expect(answer.status).toBe(status);
    });

    it("a foreign key still in use", async () => {
      await both.refused("23503", (db) => db.from("zz_parent").delete().eq("id", 2), ["zz_parent"]);
    });
  });

  describe("functions", () => {
    it.each<[string, unknown, Operation]>([
      ["a text", "1-5-cc", (db) => db.rpc("zz_defaults", { a: 1 })],
      ["a null argument, not its default", "1-5-null", (db) => db.rpc("zz_defaults", { a: 1, c: null })],
      ["an undefined argument, so its default", "1-5-cc", (db) => db.rpc("zz_defaults", { a: 1, c: undefined })],
      ["bigints", "1-2-3", (db) => db.rpc("zz_defaults", { a: 1n, b: 2n, c: 3n })],
      ["a bigint inside jsonb, exactly, as text", { type: "object", p: { n: "9007199254740993" }, a: null, b: null }, (db) =>
        db.rpc("zz_shapes", { p: { n: 9007199254740993n }, a: null })],
      ["numbers as text", "1-2-3", (db) => db.rpc("zz_defaults", { a: "1", b: "2", c: 3 })],
      ["the overload that fits", "text", (db) => db.rpc("zz_either", { a: 1, c: "x" })],
      ["a null text", null, (db) => db.rpc("zz_null_text")],
      ["a jsonb null", null, (db) => db.rpc("zz_json_null")],
      ["a row of nulls", { id: null, name: null, mood: null }, (db) => db.rpc("zz_null_row")],
      ["output arguments", { a: 1, b: "x" }, (db) => db.rpc("zz_out")],
      ["a time, to the microsecond", "2026-01-02T03:04:05.123456+00:00", (db) => db.rpc("zz_instant")],
      ["a set of numbers", [1, 2, 3], (db) => db.rpc("zz_scalars", { n: 3 })],
      ["an empty set", [], (db) => db.rpc("zz_scalars", { n: 0 })],
      ["a table", [{ v: 1 }, { v: 2 }], (db) => db.rpc("zz_table", { n: 2 })],
      ["an empty table", [], (db) => db.rpc("zz_table", { n: 0 })],
      ["nothing", null, (db) => db.rpc("zz_nothing")],
      ["a list for jsonb and a list for text[]", { type: "array", p: [1, { a: 2 }], a: ["x", "y,z"], b: null }, (db) =>
        db.rpc("zz_shapes", { p: [1, { a: 2 }], a: ["x", "y,z"] })],
      ["text for jsonb", { type: "string", p: "str", a: null, b: null }, (db) => db.rpc("zz_shapes", { p: "str", a: null, b: null })],
      ["empty lists", { type: "object", p: {}, a: [], b: [] }, (db) => db.rpc("zz_shapes", { p: {}, a: [], b: [] })],
      ["a list spelled for Postgres", { type: "number", p: 1, a: ["x", "y"], b: null }, (db) => db.rpc("zz_shapes", { p: 1, a: "{x,y}" })],
    ])("answers %s", async (_, data, operation) => {
      expect((await both.ok(operation)).data).toEqual(data);
    });

    it("runs once per call", async () => {
      await both.ok((db) => db.rpc("zz_count_calls"), ["zz_nokey"]);
      const { data } = await both.stack.direct.from("zz_nokey").select("*");
      expect(data).toHaveLength(1);
    });

    it.each<[string, string, number, Operation]>([
      ["a word for a number", "22P02", 400, (db) => db.rpc("zz_defaults", { a: "one" })],
      ["a word for a list", "22P02", 400, (db) => db.rpc("zz_shapes", { p: 1, a: "word" })],
      ["an object for a list", "22P02", 400, (db) => db.rpc("zz_shapes", { p: 1, a: { b: 1 } })],
      ["an overload that could be either", "PGRST203", 300, (db) => db.rpc("zz_either", { a: 1 })],
      // Callers read this one as "the function is broken", not "not installed".
      ["a type error inside a function that exists", "42883", 404, (db) => db.rpc("zz_type_error")],
      ["the message, detail and hint a function raises", "P0001", 400, (db) =>
        db.rpc("zz_raise", { p_code: "P0001", p_message: "memory_epoch_conflict", p_detail: "the detail", p_hint: "the hint" })],
      ["an empty detail and hint", "P0001", 400, (db) => db.rpc("zz_raise", { p_code: "P0001", p_message: "m", p_detail: "" })],
      ["a status of its own", "PT418", 418, (db) => db.rpc("zz_raise", { p_code: "PT418", p_message: "teapot" })],
    ])("refuses %s", async (_, code, status, operation) => {
      expect((await both.refused(code, operation)).status).toBe(status);
    });

    // 40001 is left out: PostgREST retries it for ever and never answers.
    it.each([
      "01000", "02000", "08000", "08006", "09000", "0A000", "0L000", "0P000", "20000", "21000", "22000", "22004", "22012", "22023", "22P02",
      "22P05", "23000", "23502", "23503", "23505", "23514", "23P01", "25000", "25006", "25P02", "26000", "28000", "28P01", "2D000", "2F000",
      "34000", "38000", "39000", "3B000", "3D000", "3F000", "40002", "40P01", "42000", "42501", "42601", "42703", "42704", "42883", "42P01",
      "42P10", "42P17", "44000", "53000", "53100", "53200", "53300", "53400", "54000", "55000", "55006", "55P03", "57000", "57014", "57P01",
      "57P03", "57P04", "58000", "58P01", "F0000", "HV000", "P0000", "P0001", "P0002", "P0003", "P0004", "XX000", "XX001", "ZZ123",
    ])("SQLSTATE %s has PostgREST's status", async (code) => {
      await both.refused(code, (db) => db.rpc("zz_raise", { p_code: code, p_message: "raised on purpose" }));
    });
  });

  it("lets a read change nothing, whatever the view it reads does", async () => {
    const reads: Operation[] = [
      (db) => db.from("zz_writing").select("*"),
      (db) => db.from("zz_writing").select("called").maybeSingle(),
      (db) => db.from("zz_writing").select("called", { count: "exact" }),
    ];
    for (const read of reads) {
      const { status, error } = await both.refused("25006", read, ["zz_nokey"]);
      expect({ status, message: error?.message }).toEqual({ status: 405, message: "cannot execute INSERT in a read-only transaction" });
    }
    // The connection is fit for a write afterwards.
    await both.ok((db) => db.rpc("zz_count_calls"), ["zz_nokey"]);
    await both.ok((db) => db.from("zz_nokey").delete().eq("b", "called"), ["zz_nokey"]);
  });

  describe("times", () => {
    it("keeps the microseconds the memory cutoff compares", async () => {
      // memory.curator.ts drops a turn recorded at or before the moment a file was wiped.
      const file = { id: id("memory_files", 1) };
      const at = "2026-01-02T03:04:05.123456+00:00";
      await both.ok((db) => db.from("memory_files").update({ learning_cutoff_at: at }).eq("id", file.id), ["memory_files"]);
      const { data } = await both.ok((db) => db.from("memory_files").select("learning_cutoff_at").eq("id", file.id).single());
      expect(data).toEqual({ learning_cutoff_at: at });
      const matching = async (operation: "gt" | "gte" | "lt" | "lte" | "eq", instant: string) =>
        ((await both.ok((db) => db.from("memory_files").select("id").eq("id", file.id)[operation]("learning_cutoff_at", instant))).data as unknown[]).length;
      expect(await matching("eq", at)).toBe(1);
      expect(await matching("gt", at)).toBe(0);
      expect(await matching("gt", "2026-01-02T03:04:05.123455+00:00")).toBe(1);
      expect(await matching("lt", "2026-01-02T03:04:05.123457+00:00")).toBe(1);
      // What a Date in between would have made of it.
      expect(await matching("lte", new Date(at).toISOString())).toBe(0);
    });

    it("returns whole seconds and trailing zeros as PostgREST does", async () => {
      await both.ok((db) => db.from("zz_types").insert([
        { id: 100, ts: "2026-01-02T03:04:05Z" },
        { id: 101, ts: "2026-01-02T03:04:05.120000Z" },
        { id: 102, ts: "0044-03-15T00:00:00Z" },
        { id: 103, ts: "infinity" },
      ]).select("id, ts"));
    });
  });

  it("versions documents from a JavaScript list", async () => {
    const tables = ["documents", "document_versions", "document_version_texts", "db_jobs"];
    const versions = [1, 2].map((row) => ({
      document_id: id("documents", row),
      id: id("document_versions", 20 + row),
      storage_path: `versions/${row}.docx`,
      source: "upload",
      filename: `Contract ${row}, "final".docx`,
      file_type: "docx",
      size_bytes: 10 + row,
      page_count: null,
    }));
    const { data } = await both.ok((db) => db.rpc("create_document_versions", { p_versions: versions }), tables);
    expect(data).toHaveLength(2);
    await both.refused("22023", (db) => db.rpc("create_document_versions", { p_versions: { not: "a list" } }), tables);
  });

  it("rejects instead of answering after throwOnError(), wherever it is in the chain", async () => {
    const thrown = async (operation: Operation) => {
      const errors = await Promise.all(
        [both.stack.rest, both.stack.direct].map((db) =>
          Promise.resolve(operation(db)).then(
            () => null,
            (error: unknown) => error as Error & { code: string; details: unknown; hint: unknown },
          )),
      );
      const [rest, direct] = errors.map(
        (error) => error && { name: error.name, message: error.message, code: error.code, details: error.details, hint: error.hint },
      );
      expect(errors[1]).toBeInstanceOf(Error);
      expect(direct).toEqual(rest);
      return direct;
    };
    expect(await thrown((db) => db.from("projects").select("nope").throwOnError().eq("id", user(1)))).toMatchObject({ code: "42703" });
    expect(await thrown((db) => db.from("projects").select("id").throwOnError().eq("id", "x").order("id").limit(1))).toMatchObject({ code: "22P02" });
    expect(await thrown((db) => db.from("projects").select("id").throwOnError().eq("id", user(1)).single())).toMatchObject({ code: "PGRST116" });
    expect(await thrown((db) => db.rpc("zz_raise", { p_code: "P0001", p_message: "m", p_hint: "h" }).throwOnError())).toMatchObject({ code: "P0001" });
    await both.ok((db) => db.from("projects").select("id").throwOnError().eq("id", id("projects", 1)));
  });

  it("runs a statement when it is awaited, each time it is", async () => {
    for (const db of [both.stack.rest, both.stack.direct]) {
      db.from("zz_nokey").insert({ a: 100, b: "never awaited" });
      const insert = db.from("zz_nokey").insert({ a: 2, b: "twice" });
      await insert;
      await insert;
    }
    await both.sameRows(["zz_nokey"]);
    const { data } = await both.stack.direct.from("zz_nokey").select("a").eq("a", 2);
    expect(data).toHaveLength(2);
  });

  it("sees a migration applied while it runs", async () => {
    await both.refused("PGRST205", (db) => db.from("zz_later").select("id"));
    await both.refused("PGRST202", (db) => db.rpc("zz_later_function", { p_a: 1 }));
    await both.refused("PGRST204", (db) => db.from("zz_nokey").insert({ a: 3, later: "x" }));
    // A name that is not there is looked for again at most once a second.
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    await both.stack.migrate(`
      create table public.zz_later (id integer primary key, note text);
      create function public.zz_later_function(p_a integer) returns integer language sql as 'select p_a + 1';
      alter table public.zz_nokey add column later text;
      alter table public.zz_child alter column note type text[] using array[note]`);
    await both.ok((db) => db.from("zz_later").insert({ id: 1, note: "x" }).select("*"));
    expect((await both.ok((db) => db.rpc("zz_later_function", { p_a: 1 }))).data).toBe(2);
    await both.ok((db) => db.from("zz_nokey").insert({ a: 3, later: "x" }).select("*"));
    // Nothing objects to a list for what the catalog still calls text.
    await both.ok((db) => db.from("zz_child").insert({ id: 41, note: ["a", "b"] }).select("*"), ["zz_child"]);
  });

  it("stores the first value after a column changed its type exactly", async () => {
    // The catalog of another process, which nothing in this one can tell.
    const elsewhere = openPostgresDb({ connectionString: both.stack.directUrl }, DATA_LOGIN);
    try {
      await both.stack.migrate(`
        create table public.zz_changing (id integer primary key, amount numeric(10,2), n integer, label character varying(4), at date);
        insert into public.zz_changing (id) values (1), (2), (3)`);
      const before = { amount: "1.23", n: 5, label: "four", at: "2026-01-02" };
      await both.ok((db) => db.from("zz_changing").upsert({ id: 1, ...before }).select("*"), ["zz_changing"]);
      expect((await elsewhere.db.from("zz_changing").update(before).eq("id", 2).select("*").single()).data).toEqual({ id: 2, amount: 1.23, n: 5, label: "four", at: "2026-01-02" });

      await both.stack.migrate(`
        alter table public.zz_changing alter column amount type numeric(12,4), alter column n type bigint,
          alter column label type text, alter column at type timestamptz`);
      // The old types would round the amount and cut the time off without a
      // word, and refuse the other two.
      const quiet = { amount: "1.2345", at: "2026-01-02T03:04:05.123456Z" };
      const after = { ...quiet, n: "9007199254740993", label: "longer than four" };
      const stored = async (id: number) =>
        (await both.stack.owners.direct.query("select amount::text, n::text, label, to_jsonb(at) as at from public.zz_changing where id = $1", [id])).rows[0];
      const exactly = { ...after, at: "2026-01-02T03:04:05.123456+00:00" };
      await both.ok((db) => db.from("zz_changing").insert({ id: 4, ...quiet }));
      expect(await stored(4)).toEqual({ ...exactly, n: null, label: null });
      await elsewhere.db.from("zz_changing").update(quiet).eq("id", 2);
      expect(await stored(2)).toMatchObject({ amount: exactly.amount, at: exactly.at });
      expect((await elsewhere.db.from("zz_changing").upsert([{ id: 3, ...after }])).error).toBeNull();
      expect(await stored(3)).toEqual(exactly);
      await both.ok((db) => db.from("zz_changing").upsert({ id: 1, ...after }).select("*"));

      await both.stack.rest.from("zz_changing").update({ ...before, ...quiet }).eq("id", 2);
      await both.stack.rest.from("zz_changing").upsert([{ id: 3, ...after }]);
      await both.sameRows(["zz_changing"]);
    } finally {
      await elsewhere.close();
    }
  });

  it("calls a function as it is now, not as it was", async () => {
    const elsewhere = openPostgresDb({ connectionString: both.stack.directUrl }, DATA_LOGIN);
    try {
      await both.stack.migrate(`
        create function public.zz_changed(p date) returns text language sql as 'select p::text';
        create function public.zz_grown(n integer) returns integer language sql as 'select n'`);
      const at = "2026-01-02T03:04:05.123456+00:00";
      const changed: Operation = (db) => db.rpc("zz_changed", { p: at });
      const grown: Operation = (db) => db.rpc("zz_grown", { n: 2 });
      expect((await both.ok(changed)).data).toBe("2026-01-02");
      expect((await both.ok(grown)).data).toBe(2);
      await changed(elsewhere.db);
      await grown(elsewhere.db);
      await both.stack.migrate(`
        drop function public.zz_changed(date); drop function public.zz_grown(integer);
        create function public.zz_changed(p timestamptz) returns jsonb language sql as 'select to_jsonb(p)';
        create function public.zz_grown(n integer) returns setof integer language sql as 'select generate_series(1, n)'`);
      expect((await both.ok(changed)).data).toBe(at);
      expect((await both.ok(grown)).data).toEqual([1, 2]);
      expect((await changed(elsewhere.db)).data).toBe(at);
      expect((await grown(elsewhere.db)).data).toEqual([1, 2]);
    } finally {
      await elsewhere.close();
    }
  });

  it("ends with the same rows in every table a test wrote to", async () => {
    await both.sameEverywhere();
  });
});
