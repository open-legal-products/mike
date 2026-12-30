import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { requestsActAsUser } from "../requestAccessMode";
import { runWithRequestContext } from "../requestContext";

describe("the database access mode", () => {
    const saved = process.env.DB_ACCESS_MODE;
    beforeEach(() => {
        delete process.env.DB_ACCESS_MODE;
    });
    afterEach(() => {
        if (saved === undefined) delete process.env.DB_ACCESS_MODE;
        else process.env.DB_ACCESS_MODE = saved;
    });

    it("is the process's DB_ACCESS_MODE", () => {
        expect(requestsActAsUser()).toBe(false);
        process.env.DB_ACCESS_MODE = "service";
        expect(requestsActAsUser()).toBe(false);
        process.env.DB_ACCESS_MODE = "user";
        expect(requestsActAsUser()).toBe(true);
    });

    it("is the same inside a signed-in request as outside one", () => {
        const inRequest = () =>
            runWithRequestContext({ accessToken: "user-token" }, () => requestsActAsUser());
        expect(inRequest()).toBe(false);
        process.env.DB_ACCESS_MODE = "user";
        expect(inRequest()).toBe(true);
    });
});
