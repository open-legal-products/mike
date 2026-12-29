import { describe, expect, it } from "vitest";
import { pollFailureClass } from "../../../observability/pollFailureGate";
import { connectFailure, sqlStateStatus, statementFailure, Unreachable } from "../errors";

const raised = (code: string, fields: object = {}) => Object.assign(new Error("as Postgres said"), { severity: "ERROR", code, ...fields });
const socket = (code: string) => Object.assign(new Error(`connect ${code} 10.0.0.7:5432`), { code, syscall: "connect" });

describe("an error Postgres raised", () => {
  it("keeps its code, message, detail and hint", () => {
    expect(statementFailure(raised("P0001", { detail: "the detail", hint: "the hint" }))).toMatchObject({
      name: "PostgrestError", status: 400,
      failure: { code: "P0001", message: "as Postgres said", details: "the detail", hint: "the hint" },
    });
    expect(statementFailure(raised("23505")).failure).toEqual({ code: "23505", message: "as Postgres said", details: null, hint: null });
  });

  it("carries nothing else: a row's position, its table or the query stay on the cause", () => {
    const { failure } = statementFailure(raised("23505", { table: "projects", where: "SQL statement", routine: "x", position: "5" }));
    expect(Object.keys(failure).sort()).toEqual(["code", "details", "hint", "message"]);
  });

  it.each([
    ["23505", 409], ["23503", 409], ["23514", 400], ["22P02", 400], ["42501", 403], ["42883", 404], ["42P01", 404], ["42703", 400],
    ["P0001", 400], ["P0002", 500], ["40001", 500], ["57014", 500], ["53300", 503], ["08006", 503], ["57P01", 503], ["PT418", 418], ["PTxyz", 500],
  ])("%s answers %d", (code, status) => {
    expect(sqlStateStatus(code)).toBe(status);
  });
});

describe("a failure to reach Postgres", () => {
  it.each([
    [socket("ECONNREFUSED"), "ECONNREFUSED"],
    [socket("ENOTFOUND"), "ENOTFOUND"],
    [new Error("Connection terminated unexpectedly"), "ECONNRESET"],
    [new Error("Connection terminated due to connection timeout"), "ETIMEDOUT"],
    [new Error("Query read timeout"), "ETIMEDOUT"],
    [new Error("Client has encountered a connection error and is not queryable"), "ECONNRESET"],
    [new Error("something new"), "08006"],
    [null, "08006"],
  ])("%s is %s, and an outage to the poll loops", (error, code) => {
    for (const failure of [connectFailure(error), statementFailure(error)]) {
      expect(failure).toBeInstanceOf(Unreachable);
      expect(failure).toMatchObject({ code, status: 503, message: `Could not connect to the database (${code})` });
      expect(failure.cause).toBe(error);
      expect(pollFailureClass(failure.failure)).toBe("dependency_unreachable");
    }
  });

  it("says nothing of the server when Postgres itself refused the connection", () => {
    const refusal = raised("28P01", { message: 'password authentication failed for user "mike_app"' });
    expect(connectFailure(refusal)).toMatchObject({ code: "28P01", status: 503, message: "Could not connect to the database (28P01)" });
  });

  it.each(["57P01", "57P02", "57P03", "08006"])("%s ends the connection, though Postgres worded it", (code) => {
    expect(statementFailure(raised(code))).toBeInstanceOf(Unreachable);
    expect(statementFailure(raised("57014"))).not.toBeInstanceOf(Unreachable);
  });

  it("tells a busy pool from a server that is away", () => {
    const failure = connectFailure(new Error("timeout exceeded when trying to connect"));
    expect(failure).not.toBeInstanceOf(Unreachable);
    expect(failure).toMatchObject({ code: "PGRST003", status: 504 });
  });
});
