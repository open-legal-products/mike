import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";

process.env.SUPABASE_URL = "http://supabase.test.local";
process.env.SUPABASE_PUBLISHABLE_KEY = "test-publishable-key";
process.env.SUPABASE_SECRET_KEY = "test-service-key";

// No database is reached: the webhook's only database work is ringRemoteTask,
// which is replaced below (its own tests cover the secret check).
vi.mock("@supabase/supabase-js", () => ({
    createClient: vi.fn(() => ({
        auth: { getUser: () => Promise.resolve({ data: { user: null }, error: null }) },
    })),
}));

const ring = vi.hoisted(() => vi.fn());
vi.mock("../../lib/a2a/remoteTasks", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../lib/a2a/remoteTasks")>()),
    ringRemoteTask: ring,
}));

import { app } from "../../app";

const ROW_ID = "0f1e2d3c-4b5a-4968-8776-655443322110";
const SECRET = "push-secret-value";

beforeEach(() => {
    ring.mockReset();
    ring.mockResolvedValue("rung");
});

describe("POST /a2a/push/:rowId", () => {
    it("answers 200 when the row is rung, reading the bearer secret", async () => {
        const res = await request(app).post(`/a2a/push/${ROW_ID}`).set("Authorization", `Bearer ${SECRET}`).send({});

        expect(res.status).toBe(200);
        expect(ring).toHaveBeenCalledTimes(1);
        expect(ring).toHaveBeenCalledWith(expect.anything(), ROW_ID, SECRET);
    });

    it("accepts the bearer scheme in any case and trims the secret", async () => {
        await request(app).post(`/a2a/push/${ROW_ID}`).set("Authorization", `bearer   ${SECRET}  `);

        expect(ring).toHaveBeenCalledWith(expect.anything(), ROW_ID, SECRET);
    });

    it("reads the secret from the notification token header", async () => {
        const res = await request(app).post(`/a2a/push/${ROW_ID}`).set("x-a2a-notification-token", ` ${SECRET} `);

        expect(res.status).toBe(200);
        expect(ring).toHaveBeenCalledWith(expect.anything(), ROW_ID, SECRET);
    });

    it("prefers the bearer secret over the token header", async () => {
        await request(app)
            .post(`/a2a/push/${ROW_ID}`)
            .set("Authorization", `Bearer ${SECRET}`)
            .set("x-a2a-notification-token", "other");

        expect(ring).toHaveBeenCalledWith(expect.anything(), ROW_ID, SECRET);
    });

    it("passes an empty secret when none is sent, and answers 401 when refused", async () => {
        ring.mockResolvedValue("refused");

        const res = await request(app).post(`/a2a/push/${ROW_ID}`);

        expect(res.status).toBe(401);
        expect(ring).toHaveBeenCalledWith(expect.anything(), ROW_ID, "");
    });

    it("does not take a non-bearer Authorization header as the secret", async () => {
        await request(app).post(`/a2a/push/${ROW_ID}`).set("Authorization", `Basic ${SECRET}`);

        expect(ring).toHaveBeenCalledWith(expect.anything(), ROW_ID, "");
    });

    it("answers 401 for a wrong secret", async () => {
        ring.mockResolvedValue("refused");

        const res = await request(app).post(`/a2a/push/${ROW_ID}`).set("Authorization", "Bearer wrong");

        expect(res.status).toBe(401);
        expect(res.text).toBe("");
    });

    it("answers 202 for an unknown row", async () => {
        ring.mockResolvedValue("unknown");

        const res = await request(app).post(`/a2a/push/${ROW_ID}`).set("Authorization", `Bearer ${SECRET}`);

        expect(res.status).toBe(202);
    });

    it("answers 202 for an id that is not a UUID, without looking it up", async () => {
        const res = await request(app).post("/a2a/push/not-a-uuid").set("Authorization", `Bearer ${SECRET}`);

        expect(res.status).toBe(202);
        expect(ring).not.toHaveBeenCalled();
    });

    it("never parses the body: malformed JSON and any content type are accepted", async () => {
        const malformed = await request(app)
            .post(`/a2a/push/${ROW_ID}`)
            .set("Authorization", `Bearer ${SECRET}`)
            .set("Content-Type", "application/json")
            .send("{not json");
        expect(malformed.status).toBe(200);

        const other = await request(app)
            .post(`/a2a/push/${ROW_ID}`)
            .set("Authorization", `Bearer ${SECRET}`)
            .set("Content-Type", "application/x-something")
            .send("whatever");
        expect(other.status).toBe(200);
        expect(ring).toHaveBeenCalledTimes(2);
    });

    it("needs no signed-in user", async () => {
        const res = await request(app).post(`/a2a/push/${ROW_ID}`).set("x-a2a-notification-token", SECRET);

        expect(res.status).toBe(200);
    });
});
