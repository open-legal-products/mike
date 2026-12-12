import { describe, it, expect, vi } from "vitest";
import request from "supertest";

const createServerSupabase = vi.hoisted(() => vi.fn());
const requireAuth = vi.hoisted(() =>
    vi.fn((_req: unknown, _res: unknown, next: () => void) => next()),
);

vi.mock("../../lib/supabase", () => ({ createServerSupabase }));
vi.mock("../../middleware/auth", () => ({
    requireAuth,
    requireMfaIfEnrolled: (_req: unknown, _res: unknown, next: () => void) =>
        next(),
}));

import { app } from "../../app";

describe("pre-rename workflow API paths", () => {
    it.each([
        ["get", "/workflows"],
        ["post", "/workflows"],
        ["get", "/workflows/11111111-1111-4111-8111-111111111111"],
        ["patch", "/workflows/11111111-1111-4111-8111-111111111111"],
        ["delete", "/workflows/11111111-1111-4111-8111-111111111111/share"],
        ["get", "/workflow-addons"],
        ["post", "/workflow-addons/addon-1/import"],
    ] as const)("answers %s %s with 410 and does no work", async (method, path) => {
        const res = await request(app)[method](path)
            .set("Authorization", "Bearer test")
            .send({ title: "ignored" });

        expect(res.status).toBe(410);
        expect(res.body).toEqual({
            code: "client_out_of_date",
            detail: expect.stringContaining("/skills and /skill-addons"),
        });
        expect(res.body.detail).toContain("Reload");
        expect(requireAuth).not.toHaveBeenCalled();
        expect(createServerSupabase).not.toHaveBeenCalled();
    });

    it("leaves paths that only share the prefix alone", async () => {
        const res = await request(app).get("/workflowsx");
        expect(res.status).toBe(404);
    });

    it("is still behind the general limiter", async () => {
        const res = await request(app).get("/workflows");
        expect(res.headers).toHaveProperty("ratelimit-limit");
    });
});
