import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";

process.env.SUPABASE_URL = "http://supabase.test.local";
process.env.SUPABASE_PUBLISHABLE_KEY = "test-publishable-key";
process.env.SUPABASE_SECRET_KEY = "test-service-key";
process.env.FRONTEND_URL = "https://mike.example";

vi.mock("@supabase/supabase-js", () => ({
    createClient: vi.fn(() => ({
        auth: { getUser: () => Promise.resolve({ data: { user: null }, error: null }) },
    })),
}));

// The signed-in person; the sign-in itself is lib/a2a/oauth.ts's (tested there).
vi.mock("../../middleware/auth", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../middleware/auth")>()),
    requireAuth: (_req: unknown, res: { locals: Record<string, unknown> }, next: () => void) => {
        res.locals.userId = "user-1";
        next();
    },
}));
const complete = vi.hoisted(() => vi.fn());
vi.mock("../../lib/a2a/oauth", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../lib/a2a/oauth")>()),
    completeA2aSignIn: complete,
}));

import { A2aRemoteError } from "../../lib/a2a/client";
import { app } from "../../app";

beforeEach(() => {
    complete.mockReset();
});

describe("GET /a2a/oauth/callback", () => {
    it("relays only the OAuth parameters to the web app's gateway, keeping the popup's opener", async () => {
        const res = await request(app).get("/a2a/oauth/callback?state=s1&code=c1&iss=https%3A%2F%2Fidp.example&other=x");

        expect(res.status).toBe(303);
        const target = new URL(res.headers.location);
        expect(target.origin + target.pathname).toBe("https://mike.example/api/a2a/oauth/finish");
        expect(Object.fromEntries(target.searchParams)).toEqual({ state: "s1", code: "c1", iss: "https://idp.example" });
        expect(res.headers["cross-origin-opener-policy"]).toBe("unsafe-none");
        expect(res.headers["referrer-policy"]).toBe("no-referrer");
    });
});

describe("GET /a2a/oauth/finish", () => {
    it("finishes the sign-in for the signed-in person and posts the result to the web app", async () => {
        complete.mockResolvedValue({ agentId: "agent-1" });

        const res = await request(app).get("/a2a/oauth/finish?state=s1&code=c1&iss=https%3A%2F%2Fidp.example");

        expect(res.status).toBe(200);
        expect(complete).toHaveBeenCalledWith(expect.anything(), { userId: "user-1", state: "s1", code: "c1", iss: "https://idp.example" });
        expect(res.text).toContain('"type":"a2a_oauth_result"');
        expect(res.text).toContain('"agentId":"agent-1"');
        expect(res.text).toContain('"https://mike.example"');
        expect(res.headers["content-security-policy"]).toMatch(/script-src 'nonce-/);
    });

    it("shows a fixed sentence when the sign-in fails or was declined, never the server's words", async () => {
        complete.mockRejectedValue(new A2aRemoteError("The sign-in server did not accept the sign-in."));
        const failed = await request(app).get("/a2a/oauth/finish?state=s1&code=c1");
        expect(failed.status).toBe(400);
        expect(failed.text).toContain("The sign-in could not be completed.");
        expect(failed.text).not.toContain("did not accept");

        const declined = await request(app).get("/a2a/oauth/finish?error=%3C%2Fscript%3Eaccess_denied");
        expect(declined.status).toBe(400);
        expect(declined.text).not.toContain("</script>access_denied");
        expect(complete).toHaveBeenCalledTimes(1);
    });
});
