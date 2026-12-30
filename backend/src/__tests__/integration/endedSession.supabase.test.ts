import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Browser, createAccount, startAuthApp, type AuthApp } from "../helpers/authApp";
import { rlsStackAvailable } from "../helpers/rlsStack";
import { authDriver } from "../../lib/auth/driver";

// A session the database has ended, asked of the running API where requests
// act as their user (DB_ACCESS_MODE=user), on whichever stack this runs on:
// through Supabase, on plain Postgres with Supabase Auth, and with the
// built-in sign-in. Supabase Auth goes on answering for a session past its
// `not_after` until the token runs out; the database does not, and every
// route has to say the same thing about it.
const PASSWORD = "a long enough password";
const EXPIRED = { code: "session_expired", detail: "Invalid or expired session" };

(rlsStackAvailable ? describe : describe.skip)("a session past its end, where requests act as their user", () => {
  let app: AuthApp;
  beforeAll(async () => {
    app = await startAuthApp({
      DB_ACCESS_MODE: "user",
      ...(process.env.SUPABASE_TEST_GATE_SECRET ? { SUPABASE_GATE_SECRET: process.env.SUPABASE_TEST_GATE_SECRET } : {}),
    });
  }, 60_000);
  afterAll(() => app?.close());

  it("is answered 401 session_expired by every route, the one that says who is signed in included", async () => {
    const email = `ended-${randomUUID().slice(0, 8)}@example.test`;
    const id = await createAccount(email, PASSWORD);
    const browser = new Browser(app.url);
    expect((await browser.signIn(email, PASSWORD)).status).toBe(200);
    expect((await browser.get("/auth/session")).status).toBe(200);
    expect((await browser.get("/projects")).status).toBe(200);

    const column = authDriver() === "builtin" ? "expires_at" : "not_after";
    const ended = await app.sql(
      `update auth.sessions set ${column} = now() - interval '1 minute' where user_id = $1 returning id`,
      [id],
    );
    expect(ended.length).toBeGreaterThan(0);

    for (const [method, path, body] of [
      ["GET", "/projects"],
      ["GET", "/user/profile"],
      ["GET", "/chat"],
      ["GET", "/library/files?limit=5"],
      ["POST", "/projects", { name: "after the end" }],
      ["GET", "/auth/session"],
    ] as const) {
      // Each as the browser was when its session ended: an answer clears its cookies.
      const answer = await browser.copy().request(method, path, body);
      expect({ path, status: answer.status, body: answer.body }).toEqual({ path, status: 401, body: EXPIRED });
    }
  });
});
