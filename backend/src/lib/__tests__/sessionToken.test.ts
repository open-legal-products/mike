import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionToken, tokenExpiry } from "../sessionToken";
import {
    RUN_TOKEN_LIFETIME_SECONDS,
    runTokenRenewer,
    signRunToken,
} from "../runTokens";
import type { Db } from "../supabase";

const SECRET = "s".repeat(40);
const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
function jwt(claims: Record<string, unknown>, secret = SECRET) {
    const body = `${part({ alg: "HS256", typ: "JWT" })}.${part(claims)}`;
    return `${body}.${createHmac("sha256", secret).update(body).digest("base64url")}`;
}
const claimsOf = (token: string) =>
    JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
const minutes = (n: number) => n * 60_000;

describe("a run's access token", () => {
    const now = Date.UTC(2026, 11, 17, 12, 0, 0);
    const userToken = (expiresInMs: number) =>
        jwt({
            sub: "user-1",
            role: "authenticated",
            aal: "aal2",
            session_id: "session-1",
            email: "user@example.test",
            iat: now / 1000 - 60,
            exp: (now + expiresInMs) / 1000,
        });

    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(now);
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    it("is never replaced for an ordinary request", async () => {
        const renew = vi.fn();
        const token = userToken(minutes(2));
        const session = new SessionToken(token, renew);
        await vi.advanceTimersByTimeAsync(minutes(10));
        expect(session.current()).toBe(token);
        expect(renew).not.toHaveBeenCalled();
    });

    it("is exchanged before each expiry while the run is going, and not after", async () => {
        let finished = false;
        const renew = vi.fn(async (current: string) => signRunToken(current, SECRET));
        const first = userToken(minutes(60));
        const session = new SessionToken(first, renew);
        session.keepFresh(() => finished);
        session.keepFresh(() => finished);

        await vi.advanceTimersByTimeAsync(minutes(54));
        expect(renew).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(minutes(1) + 1);
        expect(renew).toHaveBeenCalledTimes(1);
        expect(renew).toHaveBeenCalledWith(first);
        expect(session.current()).not.toBe(first);

        // Four hours in, the token in hand has always been valid.
        for (let elapsed = 55; elapsed < 240; elapsed += 1) {
            await vi.advanceTimersByTimeAsync(minutes(1));
            expect(tokenExpiry(session.current())!).toBeGreaterThan(Date.now());
        }
        const calls = renew.mock.calls.length;
        expect(calls).toBeGreaterThan(15);

        finished = true;
        await vi.advanceTimersByTimeAsync(minutes(60));
        expect(renew.mock.calls.length).toBeLessThanOrEqual(calls + 1);
    });

    it("stops at a refusal and keeps the token it has", async () => {
        const renew = vi.fn(async () => null);
        const token = userToken(minutes(6));
        const session = new SessionToken(token, renew);
        session.keepFresh(() => false);
        await vi.advanceTimersByTimeAsync(minutes(30));
        expect(renew).toHaveBeenCalledTimes(1);
        expect(session.current()).toBe(token);
    });

    it("retries a failed exchange while the token still works, then reports once", async () => {
        const failed = vi.fn();
        const renew = vi.fn(async () => {
            throw new Error("database unreachable");
        });
        const session = new SessionToken(userToken(minutes(6)), renew, failed);
        session.keepFresh(() => false);
        await vi.advanceTimersByTimeAsync(minutes(30));
        expect(renew.mock.calls.length).toBeGreaterThan(3);
        expect(failed).toHaveBeenCalledTimes(1);
    });

    it("recovers when a retry succeeds", async () => {
        const failed = vi.fn();
        const renew = vi
            .fn<(current: string) => Promise<string | null>>()
            .mockRejectedValueOnce(new Error("blip"))
            .mockImplementation(async (current) => signRunToken(current, SECRET));
        const first = userToken(minutes(6));
        const session = new SessionToken(first, renew, failed);
        session.keepFresh(() => false);
        await vi.advanceTimersByTimeAsync(minutes(3));
        expect(session.current()).not.toBe(first);
        expect(failed).not.toHaveBeenCalled();
    });
});

describe("signing a run token", () => {
    const token = jwt({
        sub: "user-1",
        role: "authenticated",
        aal: "aal2",
        session_id: "session-1",
        amr: [{ method: "totp", timestamp: 1 }],
        iat: 1000,
        exp: 4600,
    });

    it("keeps every claim and changes only the times", () => {
        const next = signRunToken(token, SECRET, 5000);
        expect(claimsOf(next)).toEqual({
            ...claimsOf(token),
            iat: 5000,
            exp: 5000 + RUN_TOKEN_LIFETIME_SECONDS,
        });
        const [header, payload, signature] = next.split(".");
        expect(signature).toBe(
            createHmac("sha256", SECRET).update(`${header}.${payload}`).digest("base64url"),
        );
    });

    it("refuses anything that is not a signed-in user's token", () => {
        expect(() => signRunToken(jwt({ role: "service_role" }), SECRET)).toThrow();
        expect(() => signRunToken(jwt({ sub: "u", role: "anon" }), SECRET)).toThrow();
        expect(() => signRunToken("not-a-token", SECRET)).toThrow();
    });

    const dbAnswering = (answer: { data: unknown; error: unknown }) => {
        const rpc = vi.fn(async () => answer);
        const userDb = vi.fn(() => ({ rpc }) as unknown as Db);
        return { rpc, userDb };
    };
    const env = { SUPABASE_RUN_TOKEN_SECRET: SECRET } as NodeJS.ProcessEnv;

    it("is not offered by a deployment without the signing secret", () => {
        expect(runTokenRenewer(dbAnswering({ data: true, error: null }).userDb, {})).toBeNull();
    });

    it("asks the database as the token's own user, and signs only on a yes", async () => {
        const yes = dbAnswering({ data: true, error: null });
        const next = await runTokenRenewer(yes.userDb, env)!(token);
        expect(yes.userDb).toHaveBeenCalledWith(token);
        expect(yes.rpc).toHaveBeenCalledWith("run_token_renewable");
        expect(claimsOf(next!).sub).toBe("user-1");

        for (const data of [false, null]) {
            const no = dbAnswering({ data, error: null });
            expect(await runTokenRenewer(no.userDb, env)!(token)).toBeNull();
        }
    });

    it("treats a refused session as final and any other failure as retryable", async () => {
        const refused = dbAnswering({ data: null, error: { code: "42501", message: "account_deletion_pending" } });
        expect(await runTokenRenewer(refused.userDb, env)!(token)).toBeNull();
        const expired = dbAnswering({ data: null, error: { code: "PGRST303", message: "JWT expired" } });
        expect(await runTokenRenewer(expired.userDb, env)!(token)).toBeNull();
        const down = dbAnswering({ data: null, error: { code: "", message: "fetch failed" } });
        await expect(runTokenRenewer(down.userDb, env)!(token)).rejects.toThrow(/renewal check failed/);
    });
});
