import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    requestsActAsUser,
    resolveRequestAccessMode,
    setRequestAccessModeResolver,
} from "../requestAccessMode";
import {
    runOutsideRequestContext,
    runWithRequestContext,
} from "../requestContext";

describe("the access mode of one request", () => {
    const saved = process.env.DB_ACCESS_MODE;
    beforeEach(() => {
        delete process.env.DB_ACCESS_MODE;
    });
    afterEach(() => {
        setRequestAccessModeResolver(null);
        if (saved === undefined) delete process.env.DB_ACCESS_MODE;
        else process.env.DB_ACCESS_MODE = saved;
    });

    const inRequest = <T>(actsAsUser: boolean | undefined, fn: () => T) =>
        runWithRequestContext({ accessToken: "user-token", actsAsUser }, fn);

    it("is the process's mode when nothing chooses per request", async () => {
        expect(await resolveRequestAccessMode("user-1")).toBe("service");
        process.env.DB_ACCESS_MODE = "user";
        expect(await resolveRequestAccessMode("user-1")).toBe("user");
    });

    it("lets a resolver move a request to user mode in a service-mode process", async () => {
        const resolver = vi.fn(({ userId }: { userId: string }) =>
            userId === "moved" ? ("user" as const) : ("service" as const),
        );
        setRequestAccessModeResolver(resolver);
        expect(await resolveRequestAccessMode("moved")).toBe("user");
        expect(await resolveRequestAccessMode("other")).toBe("service");
    });

    it("never asks the resolver when the process itself is in user mode", async () => {
        process.env.DB_ACCESS_MODE = "user";
        const resolver = vi.fn(() => "service" as const);
        setRequestAccessModeResolver(resolver);
        expect(await resolveRequestAccessMode("user-1")).toBe("user");
        expect(resolver).not.toHaveBeenCalled();
    });

    it("answers what the request was given, across awaits", async () => {
        await inRequest(true, async () => {
            await new Promise((resolve) => setTimeout(resolve, 1));
            expect(requestsActAsUser()).toBe(true);
        });
        process.env.DB_ACCESS_MODE = "user";
        expect(inRequest(false, () => requestsActAsUser())).toBe(false);
    });

    it("falls back to the process's mode outside a request or an undecided one", () => {
        expect(requestsActAsUser()).toBe(false);
        expect(inRequest(undefined, () => requestsActAsUser())).toBe(false);
        expect(
            inRequest(true, () => runOutsideRequestContext(() => requestsActAsUser())),
        ).toBe(false);
        process.env.DB_ACCESS_MODE = "user";
        expect(requestsActAsUser()).toBe(true);
        expect(inRequest(undefined, () => requestsActAsUser())).toBe(true);
    });

    it("answers for a named environment alone", () => {
        expect(inRequest(true, () => requestsActAsUser({}))).toBe(false);
        expect(requestsActAsUser({ DB_ACCESS_MODE: "user" })).toBe(true);
    });
});
