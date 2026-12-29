import { expect, it } from "vitest";
import type { Db, DbResponse } from "../../types";
import { comparison, type Operation } from "./stack/compare";
import { id } from "./stack/seed";
import { answerOf, describeStack } from "./stack/stack";

/**
 * Where the two drivers answer differently, each with both answers, so that a
 * change on either side is noticed. No caller in this backend depends on one
 * of them; docs/plain-postgres.md lists those worth knowing.
 */
describeStack("known differences between the drivers", () => {
  const both = comparison();
  const answers = async (operation: Operation) => {
    const [rest, direct] = [await operation(both.stack.rest), await operation(both.stack.direct)].map((response: DbResponse<unknown>) => ({
      ...answerOf(response),
      code: response.error?.code,
    }));
    return { rest, direct };
  };

  it("a missing name gets no suggestion", async () => {
    for (const operation of [
      (db: Db) => db.from("project").select("id"),
      (db: Db) => db.rpc("zz_nothin"),
    ]) {
      expect((await operation(both.stack.rest)).error?.hint).toMatch(/^Perhaps you meant/);
      expect((await operation(both.stack.direct)).error?.hint).toBeNull();
    }
  });

  it("a refused head request says why", async () => {
    const head = (column: string): Operation => (db) => db.from("projects").select(column, { count: "exact", head: true });
    const { rest, direct } = await answers(head("nope"));
    expect(rest).toMatchObject({ error: { message: "" }, status: 400 });
    expect(rest.code).toBeUndefined();
    expect(direct).toMatchObject({ code: "42703", count: null, status: 400 });

    // supabase-js turns this 404 into a success without a count.
    const missing = await answers((db) => db.from("zz_missing").select("*", { count: "exact", head: true }));
    expect(missing.rest).toMatchObject({ error: null, count: null, status: 204 });
    expect(missing.direct).toMatchObject({ code: "PGRST205", status: 404 });
  });

  it("text with a NUL character matches nothing, not what comes before the NUL", async () => {
    const name = "nul";
    await both.ok((db) => db.from("projects").update({ name }).eq("id", id("projects", 1)));
    const cut = `${name}\0x`;
    for (const operation of [
      (db: Db) => db.from("projects").select("name").eq("name", cut),
      (db: Db) => db.from("projects").select("name").ilike("name", cut),
      (db: Db) => db.from("projects").select("name").in("name", [cut]),
    ]) {
      const { rest, direct } = await answers(operation);
      expect(rest).toMatchObject({ data: [{ name }], status: 200 });
      expect(direct).toMatchObject({ data: [], status: 200 });
    }
    // An order among text has no place for one.
    const { rest, direct } = await answers((db) => db.from("projects").select("name").eq("id", id("projects", 1)).gt("name", cut));
    expect(rest).toMatchObject({ data: [], status: 200 });
    expect(direct).toMatchObject({ code: "22021", status: 400 });
  });

  it("a page that is not a number is refused, not ignored", async () => {
    const { rest, direct } = await answers((db) => db.from("projects").select("id").limit(Number.NaN));
    expect(rest).toMatchObject({ error: null, status: 200 });
    expect(direct).toMatchObject({ code: "PGRST100", status: 400 });
  });

  // Postgres reads the payload as a row of the table, so in its columns' order;
  // PostgREST lists the columns itself, by name. The code and the status are the same.
  it("of two values that do not fit, the first in the table is named, not the first by name", async () => {
    const { rest, direct } = await answers((db) => db.from("projects").insert({ name: "x", user_id: "a user", org_id: "an org" }));
    const refused = { code: "22P02", status: 400 };
    expect(rest).toMatchObject({ ...refused, error: { message: 'invalid input syntax for type uuid: "an org"' } });
    expect(direct).toMatchObject({ ...refused, error: { message: 'invalid input syntax for type uuid: "a user"' } });
  });

  it("what the backend does not use is refused, though PostgREST has it", async () => {
    const project = id("projects", 1);
    const beyond: [string, Operation][] = [
      ["an alias", (db) => db.from("projects").select("title:name")],
      ["a cast", (db) => db.from("projects").select("created_at::date")],
      ["an aggregate", (db) => db.from("projects").select("id.count()")],
      ["a JSON path in a select list", (db) => db.from("db_jobs").select("payload->userId")],
      ["a nested embed", (db) => db.from("org_members").select("organizations(id, projects(id))")],
      ["a group in or()", (db) => db.from("projects").select("id").or(`and(id.eq.${project},name.is.null),name.is.null`)],
      ["a list in or()", (db) => db.from("projects").select("id").or(`id.in.(${project})`)],
      ["another operator", (db) => db.from("projects").select("id").filter("name", "like", "%")],
      ["a negated operator name", (db) => db.from("projects").select("id").filter("name", "not.eq", "x")],
      ["an embed after a write", (db) => db.from("org_members").update({ role: "owner" }).eq("id", id("org_members", 1)).select("id, organizations(id)")],
      ["single() on a function", (db) => db.rpc("zz_out").single()],
    ];
    for (const [what, operation] of beyond) {
      const { rest, direct } = await answers(operation);
      // Aggregates are off by default in PostgREST as well.
      expect([what, rest.error === null]).toEqual([what, what !== "an aggregate"]);
      expect([what, direct.code, direct.status]).toEqual([what, "PGRST100", 400]);
    }
    await both.sameRows(["org_members"]);
  });

  it("serialization_failure comes back as an error; PostgREST retries it for ever", async () => {
    const { error, status } = await both.stack.direct.rpc("zz_raise", { p_code: "40001", p_message: "conflict" });
    expect({ code: error?.code, message: error?.message, status }).toEqual({ code: "40001", message: "conflict", status: 500 });
  });
});
