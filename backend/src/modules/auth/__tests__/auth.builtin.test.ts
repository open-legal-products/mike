import { gzipSync } from "node:zlib";
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Nothing below may get as far as a session, an account or a handoff ticket.
const reached = vi.hoisted(() => vi.fn((): unknown => { throw new Error("reached the driver"); }));
vi.mock("../../../lib/auth/session", () => ({ createSessionClient: reached }));
vi.mock("../../../lib/auth/admin", () => ({ createAdminAuth: reached }));
vi.mock("../../../lib/authHandoff", () => ({ issueAuthHandoff: reached, consumeAuthHandoff: reached }));

import { authRouter } from "../auth.routes";

const app = express();
app.use(express.json());
app.use("/auth", authRouter);
const origin = "https://mike.example.test";
const email = "ada@example.test";

beforeEach(() => {
  for (const [name, value] of Object.entries({
    AUTH_DRIVER: "builtin", DB_DRIVER: "postgres", FRONTEND_URL: origin, SSO_ENABLED: "true",
    MIKE_FIRST_RUN_SETUP: "true", MIKE_SIGNUP_EMAIL_CONFIGURED: "true",
  })) vi.stubEnv(name, value);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("auth routes the built-in sign-in serves only once they are set up", () => {
  it.each([
    ["/auth/signup", { email }, "signup_disabled"],
    ["/auth/signup", { nonsense: true }, "signup_disabled"],
    ["/auth/oauth", { provider: "google" }, "provider_disabled"],
    ["/auth/password-reset", { email }, "email_links_unavailable"],
  ])("refuses POST %s %j with a reason", async (path, body, code) => {
    const answer = await request(app).post(path).set("Origin", origin).send(body);
    expect(answer.status).toBe(403);
    expect(answer.body).toEqual({ code, detail: expect.stringMatching(/\.$/) });
    expect(answer.headers["set-cookie"]).toBeUndefined();
    expect(reached).not.toHaveBeenCalled();
  });

  it("still checks the origin first", async () => {
    const answer = await request(app).post("/auth/signup").set("Origin", "https://elsewhere.example").send({ email });
    expect(answer.status).toBe(403);
    expect(answer.body.code).not.toBe("signup_disabled");
  });

  it("serves them with Supabase Auth", async () => {
    vi.stubEnv("AUTH_DRIVER", "");
    vi.spyOn(console, "error").mockImplementation(() => {});
    const answer = await request(app).post("/auth/password-reset").set("Origin", origin).send({ email });
    expect(answer.body.code).not.toBe("email_links_unavailable");
    expect(reached).toHaveBeenCalled();
  });

  it("serves the mailed ones once it has a mail server, and Google once it has a client", async () => {
    vi.stubEnv("SMTP_HOST", "smtp.example.test");
    vi.stubEnv("GOOGLE_SIGN_IN_OAUTH_CLIENT_ID", "a-client");
    vi.stubEnv("GOOGLE_SIGN_IN_OAUTH_CLIENT_SECRET", "a-secret");
    vi.spyOn(console, "error").mockImplementation(() => {});
    const chosen = { token: "t".repeat(43), password: "a long enough password" };
    for (const [path, body] of [
      ["/auth/signup", { email }], ["/auth/signup/confirm", chosen], ["/auth/password-reset", { email }], ["/auth/password-reset/confirm", chosen],
      ["/auth/oauth", { provider: "google" }],
    ] as const) {
      reached.mockClear();
      await request(app).post(path).set("Origin", origin).send(body);
      expect(reached, path).toHaveBeenCalled();
    }
  });

  it("lets nobody sign up once that is closed, and still mails resets", async () => {
    vi.stubEnv("SMTP_HOST", "smtp.example.test");
    vi.stubEnv("AUTH_SIGNUP_DISABLED", "true");
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await request(app).post("/auth/signup").set("Origin", origin).send({ email })).body.code).toBe("signup_disabled");
    expect(reached).not.toHaveBeenCalled();
    await request(app).post("/auth/password-reset").set("Origin", origin).send({ email });
    expect(reached).toHaveBeenCalled();
  });

  it("has no address for Google or a company login to send people to with Supabase Auth", async () => {
    vi.stubEnv("AUTH_DRIVER", "");
    for (const answer of [
      await request(app).get("/auth/callback/google?code=x&state=y"), await request(app).get("/auth/sso/saml2/sp/metadata?providerId=x"),
      await request(app).post("/auth/sso/saml2/sp/acs/x").type("form").send({ SAMLResponse: "x" }),
    ]) expect(answer.status).toBe(404);
  });
});

describe("a company login's answer", () => {
  // Anybody can post one. A small compressed body that unpacks to megabytes is refused unread.
  it("is not unpacked when it arrives compressed", async () => {
    const body = gzipSync(`SAMLResponse=${"A".repeat(300 * 1024)}`);
    const answer = await request(app).post("/auth/sso/saml2/sp/acs/x")
      .set("Content-Type", "application/x-www-form-urlencoded").set("Content-Encoding", "gzip").send(body);
    expect(answer.status).toBe(415);
    expect(reached).not.toHaveBeenCalled();
  });
});

describe("a link posted to the wrong sign-in", () => {
  it("is no link of Supabase Auth's", async () => {
    vi.stubEnv("AUTH_DRIVER", "");
    reached.mockReturnValueOnce({ auth: {} }).mockReturnValueOnce({ auth: {} });
    for (const path of ["/auth/signup/confirm", "/auth/password-reset/confirm"]) {
      const answer = await request(app).post(path).set("Origin", origin).send({ token: "t", password: "a long enough password" });
      expect({ status: answer.status, code: answer.body.code }).toEqual({ status: 403, code: "otp_expired" });
    }
  });

  it.each([{}, { token: "t" }, { token: "", password: "a long enough password" }, { token: "t", password: "short" }, { token: ["t"], password: "a long enough password" }])(
    "is not read when it is not one: %j", async (body) => {
      vi.stubEnv("SMTP_HOST", "smtp.example.test");
      for (const path of ["/auth/signup/confirm", "/auth/password-reset/confirm"]) {
        expect((await request(app).post(path).set("Origin", origin).send(body)).status).toBe(400);
      }
      expect(reached).not.toHaveBeenCalled();
    });
});
