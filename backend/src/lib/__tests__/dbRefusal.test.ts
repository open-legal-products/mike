import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
    DB_REFUSAL_TEXT,
    dbFailureDetail,
    dbRefusalIs,
    dbRefusalKind,
    rethrowSessionOver,
    rpcFailure,
} from "../dbRefusal";

describe("a database function's refusal", () => {
    it("is named by its SQLSTATE", () => {
        expect(dbRefusalKind({ code: "22023" })).toBe("validation");
        expect(dbRefusalKind({ code: "42501" })).toBe("forbidden");
        expect(dbRefusalKind({ code: "P0002" })).toBe("not_found");
        expect(dbRefusalKind({ code: "22P02" })).toBe("invalid_id");
        expect(dbRefusalKind({ code: "23514" })).toBe("conflict");
    });

    it("is not a fault, a missing error or a code that is not text", () => {
        for (const error of [null, undefined, {}, { code: "XX000" }, { code: 42501 }, new Error("22023")])
            expect(dbRefusalKind(error)).toBeNull();
    });

    it("leaves an ended session and the gate's refusal to the caller that answers them", () => {
        const over = { code: "42501", message: "session_not_found" };
        const gate = { code: "42501", message: "direct access to the database API is not allowed" };
        expect(dbRefusalKind(over)).toBeNull();
        expect(dbRefusalKind(gate)).toBeNull();
        expect(rpcFailure(over)).toEqual({ ok: false, kind: "error", error: over });
    });

    it("gives a failed query's message as a detail, and throws an ended session on", () => {
        expect(dbFailureDetail({ code: "57014", message: "statement timeout" })).toBe("statement timeout");
        expect(dbFailureDetail(null, "Failed to load")).toBe("Failed to load");
        const over = { code: "42501", message: "session_not_found" };
        expect(() => dbFailureDetail(over)).toThrow();
        expect(() => rethrowSessionOver(new Error("lookup failed", { cause: over }))).toThrow("lookup failed");
        expect(() => rethrowSessionOver(new Error("lookup failed"))).not.toThrow();
    });

    it("becomes a service failure with the function's sentence", () => {
        expect(rpcFailure({ code: "22023", message: "emails is required" })).toEqual({
            ok: false,
            kind: "validation",
            detail: "emails is required",
        });
        expect(rpcFailure({ code: "22P02", message: "invalid input syntax for type uuid" }, { invalid_id: "Not found" })).toEqual({
            ok: false,
            kind: "not_found",
            detail: "Not found",
        });
    });

    it("leaves a fault internal, with the error kept", () => {
        const error = { code: "XX000", message: "boom" };
        expect(rpcFailure(error)).toMatchObject({ ok: false, kind: "error", error });
    });

    it("tells apart by text only refusals the schema really raises", () => {
        const schema = readFileSync(path.resolve(__dirname, "../../../schema.sql"), "utf8");
        for (const text of Object.values(DB_REFUSAL_TEXT)) expect(schema).toContain(text);
        const owed = { code: "42501", message: "mfa_verification_required" };
        expect(dbRefusalIs(owed, "forbidden", "secondFactorOwed")).toBe(true);
        expect(dbRefusalIs({ ...owed, code: "22023" }, "forbidden", "secondFactorOwed")).toBe(false);
        expect(dbRefusalIs({ code: "42501", message: "other" }, "forbidden", "secondFactorOwed")).toBe(false);
    });
});
