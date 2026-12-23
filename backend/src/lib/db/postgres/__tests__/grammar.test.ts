import { describe, expect, it } from "vitest";
import inventory from "../../../../../tools/db-surface-inventory.json";
import { parseAlternatives, parseColumnPath, parseCondition, parseMembership, parseName, parseSelect } from "../grammar";

const refusal = expect.objectContaining({ code: "PGRST100", status: 400 });
const refused = (parse: () => unknown) => {
  try {
    parse();
  } catch (error) {
    return error;
  }
  throw new Error("accepted");
};

/** Names no table, column, function, argument or JSON key of this schema could have. */
const HOSTILE = [
  "", " ", "id ", " id", 'id"', "id'", 'id"; drop table projects; --', "id--", "id/**/", "id;", "id\n", "id\u0000", "1id", "id)", "(id",
  "id,name", "public.projects", "*", "ïd", "ｉｄ", "id\u200b", "id\u00a0", "a".repeat(64), "pg_catalog.pg_shadow", "$1", "id::text", "id->x", "\\id",
];

describe("names", () => {
  it.each(["id", "_x", "Id2", "a$b", "a".repeat(63)])("accepts %s", (name) => {
    expect(parseName(name, "column")).toBe(name);
  });
  it.each([...HOSTILE, null, undefined, 5, {}, ["id"]])("refuses %j", (name) => {
    expect(refused(() => parseName(name, "column"))).toEqual(refusal);
  });
  it("does not repeat a long name in the refusal", () => {
    expect((refused(() => parseName("x".repeat(100_000), "column")) as Error).message.length).toBeLessThan(200);
  });
});

describe("select lists", () => {
  it("reads columns, embeds and their columns, ignoring white space", () => {
    expect(parseSelect("id,\n  name , organizations!inner ( id, name ), notes(*), *")).toEqual({
      columns: [{ name: "id" }, { name: "name" }, { star: true }],
      embeds: [
        { relation: "organizations", inner: true, columns: [{ name: "id" }, { name: "name" }] },
        { relation: "notes", inner: false, columns: [{ star: true }] },
      ],
    });
  });

  it("reads every select list the backend sends", () => {
    const lists = new Set(inventory.selects.byTable.map((entry) => entry.slice(entry.indexOf(": ") + 2)));
    expect(lists.size).toBe(inventory.selects.distinct);
    for (const list of lists) {
      const { columns, embeds } = parseSelect(list);
      const names = [...columns, ...embeds.flatMap((embed) => [{ name: embed.relation }, ...embed.columns])];
      // Nothing dropped, nothing invented.
      expect(names.map((each) => ("name" in each ? each.name : "*")).sort()).toEqual(
        list.replace(/!inner/g, "").split(/[\s,()]+/).filter(Boolean).sort(),
      );
    }
  });

  it.each([
    "", "  ", ",", "id,", ",id", "id,,name", "id name(", "notes(", "notes()", "notes(id", "notes(id))", "notes(id)x", "notes(id)(id)",
    "notes(a(b))", "(id)", "title:name", "name::text", "id.count()", "count()", "payload->x", "payload->>x", "...notes(id)", "notes!left(id)",
    "notes!fk(id)", "notes!inner!inner(id)", "notes(id),notes(body)", 'id"', '"id"', "id;select 1", "id--", "id/*", "*;", "**", "notes(*;)",
    'notes(id") from pg_shadow --)', "ïd", "id\u0000", "x".repeat(16_385), null, 5, ["id"],
  ])("refuses %j", (list) => {
    expect(refused(() => parseSelect(list))).toEqual(refusal);
  });

  it("takes time proportional to the length of a hostile list", () => {
    const started = performance.now();
    for (const list of ["(".repeat(16_000), "a(".repeat(8_000), "a,".repeat(8_000), "a!inner".repeat(2_000), "a(b".repeat(5_000)]) {
      expect(refused(() => parseSelect(list))).toEqual(refusal);
    }
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe("filter columns", () => {
  it.each([
    ["id", { relation: null, column: "id", steps: [] }],
    ["organizations.deleted_at", { relation: "organizations", column: "deleted_at", steps: [] }],
    ["payload->>userId", { relation: null, column: "payload", steps: [{ key: "userId", text: true }] }],
    ["payload->base->>userId", { relation: null, column: "payload", steps: [{ key: "base", text: false }, { key: "userId", text: true }] }],
  ])("reads %s", (path, parsed) => {
    expect(parseColumnPath(path)).toEqual(parsed);
  });

  it("reads every column the backend filters by", () => {
    for (const use of [...Object.keys(inventory.relationFilters), ...Object.keys(inventory.jsonPathOrOtherFilterTargets)]) {
      const path = /^\w+\((.*)\)$/.exec(use)?.[1] as string;
      const { relation, column, steps } = parseColumnPath(path);
      const text = steps.map((step) => `${step.text ? "->>" : "->"}${step.key}`).join("");
      expect(`${relation ? `${relation}.` : ""}${column}${text}`).toBe(path);
    }
  });

  it.each([
    ...HOSTILE.filter((name) => !["id->x", "public.projects", "pg_catalog.pg_shadow"].includes(name)),
    "a.b.c", ".id", "id.", "->x", "payload->", "payload->>", "payload->>a->b", "payload->>a->>b", "payload->'a'", 'payload->"a"', "payload->a b",
    "payload->0", "payload->>x' or '1'='1", "payload#>>{a}", "notes.payload->>a", "x".repeat(16_385),
  ])("refuses %j", (path) => {
    expect(refused(() => parseColumnPath(path))).toEqual(refusal);
  });
});

describe("conditions", () => {
  it("keeps the value as text, whatever is in it", () => {
    for (const value of ["' or 1=1 --", 'a"b', "$1", "\\", "a,b)", "%", "漢", ""]) {
      expect(parseCondition("id", "eq", value)).toMatchObject({ kind: "compare", operator: "eq", value, negated: false });
    }
    expect(parseCondition("id", "neq", 5)).toMatchObject({ value: "5" });
    expect(parseCondition("id", "gte", null)).toMatchObject({ value: "null" });
    expect(parseCondition("id", "ilike", "x", true)).toMatchObject({ negated: true });
  });

  it.each([[null, "NULL"], ["null", "NULL"], ["NULL", "NULL"], [true, "TRUE"], [false, "FALSE"], ["unknown", "UNKNOWN"], ["not_null", "NOT NULL"]])(
    "is %j",
    (value, test) => {
      expect(parseCondition("id", "is", value)).toMatchObject({ kind: "is", test });
    },
  );
  it.each(["", "nul", "null or true", undefined, 1, {}, "toString", "__proto__"])("refuses is %j", (value) => {
    expect(refused(() => parseCondition("id", "is", value))).toEqual(refusal);
  });
  it.each(["", "=", "EQ", "not.eq", "like", "cs", "fts", "in", "eq ", "eq or", "constructor", "__proto__", "toString", null, undefined])(
    "refuses the operator %j",
    (operator) => {
      expect(refused(() => parseCondition("id", operator as string, "x"))).toEqual(refusal);
    },
  );

  it("spells the values of a list", () => {
    expect(parseMembership("id", ["a,b", 1, null, true])).toMatchObject({ kind: "in", values: ["a,b", "1", "null", "true"] });
    expect(parseMembership("id", ["", "a"])).toMatchObject({ values: ["", "a"] });
    for (const blank of [[""], ["", ""], []]) expect(parseMembership("id", blank)).toMatchObject({ values: [] });
    for (const values of ["(1,2)", null, undefined, { 0: "a" }]) {
      expect(refused(() => parseMembership("id", values))).toEqual(refusal);
    }
  });
});

describe("alternatives", () => {
  it("reads both strings the backend sends", () => {
    const strings = Object.keys(inventory.filterStrings).filter((use) => use.startsWith("or("));
    expect(strings).toHaveLength(3);
    for (const use of strings) {
      const text = use.slice(3, -1).replace(/\$\{\w+\}/, "2026-01-02T03:04:05.123Z");
      const conditions = parseAlternatives(text);
      expect(conditions).toHaveLength(2);
      expect(conditions.map((each) => each.kind).sort()).toEqual(["compare", "is"]);
    }
  });

  it("reads bare and quoted values", () => {
    expect(parseAlternatives('a.lt.2026-01-02T03:04:05.123+00:00,b.eq."x,y.(z)\\"\\\\",c.is.null,d.eq.')).toMatchObject([
      { path: { column: "a" }, operator: "lt", value: "2026-01-02T03:04:05.123+00:00" },
      { path: { column: "b" }, operator: "eq", value: 'x,y.(z)"\\' },
      { path: { column: "c" }, test: "NULL" },
      { path: { column: "d" }, value: "" },
    ]);
  });

  it.each([
    "", "a", "a.eq", "a.eq.1,", ",a.eq.1", "a.eq.1,,b.eq.1", "a.eq.1)", "a.eq.(1)", "and(a.eq.1,b.eq.2)", "or(a.eq.1)", "not.a.eq.1", "a.not.is.null",
    "a.in.(1,2)", 'a.eq."1', 'a.eq."1"x', 'a.eq.1"', "a.eq.1\\", "a.b.eq.1", "a->>b;.eq.1", "a b.eq.1", 'a".eq.1', "a.like.1", "a.eq.1,b", "a.is.x",
    "x".repeat(16_385), null, ["a.eq.1"],
  ])("refuses %j", (filters) => {
    expect(refused(() => parseAlternatives(filters))).toEqual(refusal);
  });

  it("takes time proportional to the length of a hostile string", () => {
    const started = performance.now();
    for (const text of ['a.eq."' + "\\".repeat(16_000), "a.eq." + "x".repeat(16_000) + "(", "a.".repeat(8_000), 'a.eq."' + '\\"'.repeat(8_000)]) {
      expect(refused(() => parseAlternatives(text))).toEqual(refusal);
    }
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
