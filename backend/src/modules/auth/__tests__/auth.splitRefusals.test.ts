import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// What reaches Sentry: an intentional refusal must not.
const sentry = vi.hoisted(() => ({
  reportError: vi.fn((..._args: unknown[]) => "event-1"),
  reportMessage: vi.fn(),
}));
vi.mock("../../../lib/observability/sentry", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ...sentry,
}));

import { protectInternalErrorResponses } from "../../../middleware/internalErrorResponse";
import { authRouter } from "../auth.routes";
import { firstRunSetupNotice } from "../auth.service";

// As app.ts mounts it: behind the sanitizer that rewrites every 5xx body.
const app = express();
app.use(express.json());
app.use(protectInternalErrorResponses);
app.use("/auth", authRouter);

const WORD_ORIGIN = "https://localhost:3200";
const handoff = { ticket: "A".repeat(43), requestId: "11111111-1111-4111-8111-111111111111" };
const REFUSAL = {
  code: "not_available_on_this_deployment",
  detail: "This sign-in step isn't available on this Mike deployment. Ask the person who runs it.",
};

/** The API of a split deployment on Supabase Auth: requests act as their users, and it holds no secret key. */
function splitApiOnSupabaseAuth() {
  vi.stubEnv("AUTH_DRIVER", "supabase");
  vi.stubEnv("DB_ACCESS_MODE", "user");
  vi.stubEnv("WORKERS_MODE", "none");
  vi.stubEnv("SUPABASE_SECRET_KEY", "");
  vi.stubEnv("SUPABASE_URL", "http://127.0.0.1:9");
  vi.stubEnv("SUPABASE_PUBLISHABLE_KEY", "publishable");
  vi.stubEnv("MIKE_FIRST_RUN_SETUP", "true");
  vi.stubEnv("FRONTEND_URL", "http://localhost:3000");
  vi.stubEnv("NODE_ENV", "test");
}

describe("sign-in routes of an API that holds no secret key", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    splitApiOnSupabaseAuth();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("refuses to redeem a Word handoff with its own code, as a 4xx nothing reports", async () => {
    const response = await request(app).post("/auth/handoff").set("Origin", WORD_ORIGIN).send(handoff);
    expect(response.status).toBe(403);
    expect(response.body).toEqual(REFUSAL);
    expect(sentry.reportError).not.toHaveBeenCalled();
    expect(sentry.reportMessage).not.toHaveBeenCalled();
  });

  it("refuses first-run setup the same way", async () => {
    const response = await request(app)
      .post("/auth/setup")
      .set("Origin", "http://localhost:3000")
      .send({ email: "first@example.test", password: "a-long-enough-password" });
    expect(response.status).toBe(403);
    expect(response.body).toEqual(REFUSAL);
    expect(sentry.reportError).not.toHaveBeenCalled();
    expect(sentry.reportMessage).not.toHaveBeenCalled();
  });

  it("answers the login page's options without asking Supabase Auth's administration, and offers no setup it would refuse", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ external: { google: true } }), { status: 200 })));
    const response = await request(app).get("/auth/options");
    vi.unstubAllGlobals();
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ setupRequired: false, google: true });
    expect(sentry.reportError).not.toHaveBeenCalled();
  });

  it("says once at startup that first-run setup is not offered there", () => {
    expect(firstRunSetupNotice()).toMatch(/MIKE_FIRST_RUN_SETUP.*cannot offer first-run setup/);
    vi.stubEnv("SUPABASE_SECRET_KEY", "held-by-this-process");
    expect(firstRunSetupNotice()).toBeNull();
    vi.stubEnv("SUPABASE_SECRET_KEY", "");
    vi.stubEnv("AUTH_DRIVER", "builtin");
    expect(firstRunSetupNotice()).toBeNull();
  });
});
