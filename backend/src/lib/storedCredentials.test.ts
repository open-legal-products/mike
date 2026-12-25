import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "./supabase";
import {
    LAST_USED_WRITE_INTERVAL_MS,
    STORED_CREDENTIAL_TRACKING_SINCE,
    deleteIdleStoredCredentials,
    recordStoredCredentialUse,
    resetRecordedStoredCredentialUse,
    storedCredentialIdleCutoff,
    storedCredentialMaxIdleDays,
} from "./storedCredentials";

type Call = {
    table: string;
    op: "update" | "delete" | null;
    payload?: Record<string, unknown>;
    filters: string[];
};

/** A chainable stand-in for the Supabase client that records each query. */
function fakeDb(
    result: (call: Call) => { data?: unknown; error?: unknown } = () => ({ data: [] }),
) {
    const calls: Call[] = [];
    const from = vi.fn((table: string) => {
        const call: Call = { table, op: null, filters: [] };
        calls.push(call);
        const query = {
            update(payload: Record<string, unknown>) {
                call.op = "update";
                call.payload = payload;
                return query;
            },
            delete() {
                call.op = "delete";
                return query;
            },
            select() {
                return query;
            },
            eq: (column: string, value: unknown) => (call.filters.push(`${column}=eq.${value}`), query),
            neq: (column: string, value: unknown) => (call.filters.push(`${column}=neq.${value}`), query),
            lt: (column: string, value: unknown) => (call.filters.push(`${column}=lt.${value}`), query),
            not: (column: string, op: string, value: unknown) =>
                (call.filters.push(`${column}=not.${op}.${value}`), query),
            or: (expression: string) => (call.filters.push(`or=(${expression})`), query),
            then: (resolve: (value: unknown) => unknown, reject?: (error: unknown) => unknown) =>
                Promise.resolve({ data: null, error: null, ...result(call) }).then(resolve, reject),
        };
        return query;
    });
    return { db: { from } as unknown as Db, calls, from };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const DAY = 24 * 60 * 60 * 1000;
const SINCE = Date.parse(STORED_CREDENTIAL_TRACKING_SINCE);

describe("recordStoredCredentialUse", () => {
    beforeEach(() => resetRecordedStoredCredentialUse());

    it("writes last_used_at only where it is unset or over an hour old", async () => {
        const { db, calls } = fakeDb();
        const now = Date.parse("2027-01-10T12:00:00.000Z");
        recordStoredCredentialUse(db, "user_mcp_connectors", "connector-1", now);
        await flush();
        expect(calls).toEqual([
            {
                table: "user_mcp_connectors",
                op: "update",
                payload: { last_used_at: "2027-01-10T12:00:00.000Z" },
                filters: [
                    "id=eq.connector-1",
                    "or=(last_used_at.is.null,last_used_at.lt.2027-01-10T11:00:00.000Z)",
                ],
            },
        ]);
    });

    it("sends at most one write an hour per credential from one process", async () => {
        const { db, calls } = fakeDb();
        const now = Date.parse("2027-01-10T12:00:00.000Z");
        recordStoredCredentialUse(db, "user_api_keys", "key-1", now);
        recordStoredCredentialUse(db, "user_api_keys", "key-1", now + 1_000);
        recordStoredCredentialUse(db, "user_api_keys", "key-1", now + LAST_USED_WRITE_INTERVAL_MS - 1);
        // Another credential, or the same id in another table, is separate.
        recordStoredCredentialUse(db, "user_api_keys", "key-2", now);
        recordStoredCredentialUse(db, "org_api_keys", "key-1", now);
        recordStoredCredentialUse(db, "user_api_keys", "key-1", now + LAST_USED_WRITE_INTERVAL_MS);
        await flush();
        expect(calls.map((call) => `${call.table}:${call.filters[0]}`)).toEqual([
            "user_api_keys:id=eq.key-1",
            "user_api_keys:id=eq.key-2",
            "org_api_keys:id=eq.key-1",
            "user_api_keys:id=eq.key-1",
        ]);
    });

    it("does nothing without an id", async () => {
        const { db, from } = fakeDb();
        recordStoredCredentialUse(db, "user_google_drive_tokens", undefined);
        recordStoredCredentialUse(db, "user_google_drive_tokens", null);
        await flush();
        expect(from).not.toHaveBeenCalled();
    });

    it("tries a failed write again a minute later, not an hour later and not at once", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        let failing = true;
        const { db, from } = fakeDb(() => (failing ? { error: { code: "57014" } } : {}));
        const now = Date.parse("2027-01-01T00:00:00.000Z");

        recordStoredCredentialUse(db, "user_mcp_connectors", "c-1", now);
        await flush();
        recordStoredCredentialUse(db, "user_mcp_connectors", "c-1", now + 59_000);
        await flush();
        expect(from).toHaveBeenCalledTimes(1);

        failing = false;
        recordStoredCredentialUse(db, "user_mcp_connectors", "c-1", now + 60_000);
        await flush();
        expect(from).toHaveBeenCalledTimes(2);
        // Recorded now: quiet again for the hour.
        recordStoredCredentialUse(db, "user_mcp_connectors", "c-1", now + 30 * 60_000);
        await flush();
        expect(from).toHaveBeenCalledTimes(2);
        warn.mockRestore();
    });

    it("never throws or rejects, and logs a failure without its message", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const secret = "postgres://user:secret@example.invalid";
        const failing = fakeDb(() => ({ error: { code: "42703", message: secret } }));
        const throwing = { from: () => { throw new Error(secret); } } as unknown as Db;

        expect(() => recordStoredCredentialUse(failing.db, "user_api_keys", "key-1")).not.toThrow();
        expect(() => recordStoredCredentialUse(throwing, "org_api_keys", "key-1")).not.toThrow();
        await flush();

        expect(warn).toHaveBeenCalledTimes(2);
        expect(JSON.stringify(warn.mock.calls)).not.toContain("secret");
        expect(warn.mock.calls).toContainEqual([
            "[stored-credentials] last-used write failed",
            { table: "user_api_keys", category: "unknown_failure", code: "42703" },
        ]);
        expect(warn.mock.calls).toContainEqual([
            "[stored-credentials] last-used write failed",
            { table: "org_api_keys", category: "operation_failed" },
        ]);
        warn.mockRestore();
    });
});

describe("storedCredentialMaxIdleDays", () => {
    // An undefined argument reads the environment: keep the shell's out.
    beforeEach(() => void vi.stubEnv("STORED_CREDENTIAL_MAX_IDLE_DAYS", ""));
    afterEach(() => void vi.unstubAllEnvs());

    it.each([undefined, "", "  ", "0", "-5", "1.5", "90d", "abc", "1e3", "99999999"])(
        "is off for %j",
        (raw) => expect(storedCredentialMaxIdleDays(raw)).toBeNull(),
    );

    it.each([["1", 1], ["90", 90], [" 365 ", 365]] as const)("reads %j as %d days", (raw, days) =>
        expect(storedCredentialMaxIdleDays(raw)).toBe(days),
    );

    it("reads STORED_CREDENTIAL_MAX_IDLE_DAYS by default", () => {
        vi.stubEnv("STORED_CREDENTIAL_MAX_IDLE_DAYS", "30");
        expect(storedCredentialMaxIdleDays()).toBe(30);
    });
});

describe("storedCredentialIdleCutoff", () => {
    it("is null when the cleanup is off", () => {
        expect(storedCredentialIdleCutoff(null, SINCE + 1000 * DAY)).toBeNull();
    });

    it("is null until a full period has passed since tracking began", () => {
        expect(storedCredentialIdleCutoff(90, SINCE)).toBeNull();
        expect(storedCredentialIdleCutoff(90, SINCE + 89 * DAY)).toBeNull();
        expect(storedCredentialIdleCutoff(90, SINCE + 90 * DAY)).toBeNull();
        expect(storedCredentialIdleCutoff(90, SINCE + 90 * DAY + 1)).toEqual(new Date(SINCE + 1));
    });

    it("is the period before now once it may apply", () => {
        const now = SINCE + 400 * DAY;
        expect(storedCredentialIdleCutoff(30, now)).toEqual(new Date(now - 30 * DAY));
    });
});

describe("deleteIdleStoredCredentials", () => {
    const originalEnv = process.env.STORED_CREDENTIAL_MAX_IDLE_DAYS;
    afterEach(() => {
        if (originalEnv === undefined) delete process.env.STORED_CREDENTIAL_MAX_IDLE_DAYS;
        else process.env.STORED_CREDENTIAL_MAX_IDLE_DAYS = originalEnv;
    });

    it("touches nothing when STORED_CREDENTIAL_MAX_IDLE_DAYS is unset or invalid", async () => {
        const { db, from } = fakeDb();
        delete process.env.STORED_CREDENTIAL_MAX_IDLE_DAYS;
        await expect(deleteIdleStoredCredentials(db, { now: SINCE + 5000 * DAY })).resolves.toBeNull();
        process.env.STORED_CREDENTIAL_MAX_IDLE_DAYS = "ninety";
        await expect(deleteIdleStoredCredentials(db, { now: SINCE + 5000 * DAY })).resolves.toBeNull();
        process.env.STORED_CREDENTIAL_MAX_IDLE_DAYS = "0";
        await expect(deleteIdleStoredCredentials(db, { now: SINCE + 5000 * DAY })).resolves.toBeNull();
        expect(from).not.toHaveBeenCalled();
    });

    it("deletes nothing before a full period has passed since tracking began", async () => {
        const { db, from } = fakeDb();
        process.env.STORED_CREDENTIAL_MAX_IDLE_DAYS = "90";
        await expect(deleteIdleStoredCredentials(db, { now: SINCE + 90 * DAY })).resolves.toBeNull();
        await expect(deleteIdleStoredCredentials(db, { now: SINCE + 30 * DAY, maxIdleDays: 90 })).resolves.toBeNull();
        expect(from).not.toHaveBeenCalled();
    });

    it("removes only credentials idle in both use and change, the way a disconnect does", async () => {
        const now = Date.parse("2027-06-01T00:00:00.000Z");
        const cutoff = "2027-03-03T00:00:00.000Z"; // 90 days earlier
        const idle = `or=(last_used_at.is.null,last_used_at.lt.${cutoff})`;
        const { db, calls } = fakeDb((call) => ({
            data: call.table === "user_mcp_connectors" ? [{ id: "a" }] : [{ id: "a" }, { id: "b" }],
        }));
        const info = vi.spyOn(console, "log").mockImplementation(() => {});

        const counts = await deleteIdleStoredCredentials(db, { now, maxIdleDays: 90 });

        expect(calls).toEqual([
            // A disabled key keeps its row, which is what holds the provider
            // off: only its secret goes.
            ...["user_api_keys", "org_api_keys"].flatMap((table) => [
                { table, op: "delete", filters: ["enabled=eq.true", `updated_at=lt.${cutoff}`, idle] },
                {
                    table,
                    op: "update",
                    payload: { encrypted_key: null, iv: null, auth_tag: null },
                    filters: ["enabled=eq.false", "encrypted_key=not.is.null", `updated_at=lt.${cutoff}`, idle],
                },
            ]),
            {
                table: "user_courtlistener_connections",
                op: "update",
                payload: { encrypted_key: null, iv: null, auth_tag: null, updated_at: "2027-06-01T00:00:00.000Z" },
                filters: ["encrypted_key=not.is.null", `updated_at=lt.${cutoff}`, idle],
            },
            {
                table: "user_mcp_connectors",
                op: "delete",
                filters: ["auth_type=neq.none", `updated_at=lt.${cutoff}`, idle],
            },
            {
                table: "user_mcp_connectors",
                op: "delete",
                filters: ["auth_type=eq.none", "encrypted_auth_config=not.is.null", `updated_at=lt.${cutoff}`, idle],
            },
            { table: "user_google_drive_tokens", op: "delete", filters: [`updated_at=lt.${cutoff}`, idle] },
            { table: "user_google_workspace_tokens", op: "delete", filters: [`updated_at=lt.${cutoff}`, idle] },
            // A remote agent with a token goes whole, as a connector does.
            {
                table: "user_a2a_agents",
                op: "delete",
                filters: ["auth_type=neq.none", `updated_at=lt.${cutoff}`, idle],
            },
        ]);
        expect(counts).toEqual({
            user_api_keys: 4,
            org_api_keys: 4,
            user_courtlistener_connections: 2,
            user_mcp_connectors: 2,
            user_google_drive_tokens: 2,
            user_google_workspace_tokens: 2,
            user_a2a_agents: 2,
        });
        expect(info).toHaveBeenCalledWith("[stored-credentials] deleted idle credentials", {
            ...counts,
            days: 90,
        });
        info.mockRestore();
    });

    it("stays quiet when nothing was idle", async () => {
        const { db } = fakeDb(() => ({ data: [] }));
        const info = vi.spyOn(console, "log").mockImplementation(() => {});
        const counts = await deleteIdleStoredCredentials(db, { now: SINCE + 400 * DAY, maxIdleDays: 30 });
        expect(Object.values(counts ?? {})).toEqual([0, 0, 0, 0, 0, 0, 0]);
        expect(info).not.toHaveBeenCalled();
        info.mockRestore();
    });

    it("fails the sweep on a database error, so the maintenance run reports it", async () => {
        const { db } = fakeDb(() => ({ error: { code: "42703", message: "column does not exist" } }));
        await expect(
            deleteIdleStoredCredentials(db, { now: SINCE + 400 * DAY, maxIdleDays: 30 }),
        ).rejects.toMatchObject({ code: "42703" });
    });
});
