import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { GATE_REFUSAL, REFUSED_SQLSTATE, SESSION_NOT_FOUND, isGateRefusal, isSessionNotFound } from "./databaseRefusals";

const schema = readFileSync(path.resolve(__dirname, "../../schema.sql"), "utf8");

/** Every `raise exception` in schema.sql that says `message`, with the statement up to its semicolon. */
function raises(message: string): string[] {
  const escaped = message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return schema.match(new RegExp(`raise exception[^;]*'${escaped}'[^;]*;`, "g")) ?? [];
}

describe("the database refusals the backend matches by text", () => {
  it.each([SESSION_NOT_FOUND, GATE_REFUSAL])("schema.sql still raises %j, as 42501", (message) => {
    const statements = raises(message);
    expect(statements.length).toBeGreaterThan(0);
    for (const statement of statements) expect(statement).toContain(`'${REFUSED_SQLSTATE}'`);
  });

  it("matches the code and the exact message, nothing looser", () => {
    expect(isSessionNotFound({ code: "42501", message: "session_not_found" })).toBe(true);
    expect(isSessionNotFound({ code: "P0002", message: "session_not_found" })).toBe(false);
    expect(isSessionNotFound({ code: "42501", message: "upload_session_not_found" })).toBe(false);
    expect(isGateRefusal({ code: "42501", message: GATE_REFUSAL })).toBe(true);
    expect(isGateRefusal({ code: "42501", message: "direct access to the database is not allowed" })).toBe(false);
    expect(isGateRefusal(null)).toBe(false);
  });
});
