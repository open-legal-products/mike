import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServerSupabase } from "../supabase";
import {
    runOutsideRequestContext,
    runWithRequestContext,
} from "../requestContext";

// The secret-key client must not be reachable from a signed-in request when
// requests are meant to reach the database as their user.
describe("createServerSupabase inside a signed-in request", () => {
    const saved = { ...process.env };
    beforeEach(() => {
        process.env.SUPABASE_URL = "http://127.0.0.1:54321";
        process.env.SUPABASE_SECRET_KEY = "secret-key-for-tests";
    });
    afterEach(() => {
        process.env = { ...saved };
    });
    const inRequest = <T>(fn: () => T) =>
        runWithRequestContext({ accessToken: "user-token" }, fn);

    it("is refused in user mode", () => {
        process.env.DB_ACCESS_MODE = "user";
        expect(() => inRequest(createServerSupabase)).toThrow(
            /secret-key database client was requested inside a signed-in request/,
        );
    });

    it("is refused across awaits and timers the request started", async () => {
        process.env.DB_ACCESS_MODE = "user";
        await inRequest(async () => {
            await new Promise((resolve) => setTimeout(resolve, 1));
            expect(createServerSupabase).toThrow(/inside a signed-in request/);
        });
    });

    it("is allowed outside a request: workers, startup, sign-in before a user is known", () => {
        process.env.DB_ACCESS_MODE = "user";
        expect(() => createServerSupabase()).not.toThrow();
    });

    it("is allowed for work explicitly run as the deployment", () => {
        process.env.DB_ACCESS_MODE = "user";
        expect(() =>
            inRequest(() => runOutsideRequestContext(createServerSupabase)),
        ).not.toThrow();
    });

    it("follows the request's own mode where the deployment runs both", () => {
        delete process.env.DB_ACCESS_MODE;
        const as = (actsAsUser: boolean) =>
            runWithRequestContext(
                { accessToken: "user-token", actsAsUser },
                () => createServerSupabase(),
            );
        expect(() => as(true)).toThrow(/inside a signed-in request/);
        expect(() => as(false)).not.toThrow();
    });

    it("is unchanged in the default mode", () => {
        delete process.env.DB_ACCESS_MODE;
        expect(() => inRequest(createServerSupabase)).not.toThrow();
        process.env.DB_ACCESS_MODE = "service";
        expect(() => inRequest(createServerSupabase)).not.toThrow();
    });
});
