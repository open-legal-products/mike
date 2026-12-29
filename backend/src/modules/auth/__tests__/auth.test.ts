import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppError } from "../../../lib/appError";

const {
  authClient,
  createRequestSupabase,
  clearRequestAuthCookies,
  issueAuthHandoff,
  consumeAuthHandoff,
} = vi.hoisted(() => ({
  authClient: {
    auth: {
      getUser: vi.fn(),
      getSession: vi.fn(),
      signInWithPassword: vi.fn(),
      signUp: vi.fn(),
      updateUser: vi.fn(),
      signInWithOAuth: vi.fn(),
      signInWithSSO: vi.fn(),
      exchangeCodeForSession: vi.fn(),
      resetPasswordForEmail: vi.fn(),
      signOut: vi.fn(),
      setSession: vi.fn(),
      mfa: {
        verify: vi.fn(),
        challengeAndVerify: vi.fn(),
      },
    },
  },
  createRequestSupabase: vi.fn(),
  clearRequestAuthCookies: vi.fn(),
  issueAuthHandoff: vi.fn(),
  consumeAuthHandoff: vi.fn(),
}));

// What each failure path reports: asserted by kind and cause, never by text.
const reportError = vi.hoisted(() => vi.fn((..._args: unknown[]) => "event-1"));
vi.mock("../../../lib/observability/sentry", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  reportError,
}));
vi.mock("../../../lib/authSession", () => ({
  createRequestSupabase,
  clearRequestAuthCookies,
  publicAuthUser: (user: {
    id: string;
    email?: string;
    new_email?: string;
    app_metadata?: { provider?: string };
  }) => ({
    id: user.id,
    email: user.email ?? "",
    pendingEmail: user.new_email ?? null,
    createdWithGoogle: user.app_metadata?.provider === "google",
  }),
}));
// The admin auth API sign-up must stay away from.
const adminApi = vi.hoisted(() => ({
  updateUserById: vi.fn(),
}));
vi.mock("../../../lib/auth/admin", () => ({
  createAdminAuth: () => adminApi,
}));
vi.mock("../../../lib/authHandoff", () => ({
  issueAuthHandoff,
  consumeAuthHandoff,
}));
vi.mock("../../../middleware/auth", () => ({
  requireAuth: (
    _req: unknown,
    res: { locals: Record<string, unknown> },
    next: () => void,
  ) => {
    res.locals.authClient = authClient;
    res.locals.authSource = "cookie";
    next();
  },
}));

import { authRouter } from "../auth.routes";
import { browserAuthUrl, passwordSchema, signupSchema } from "../auth.service";

const app = express();
app.use(express.json());
app.use("/auth", authRouter);

const origin = "https://app.example.test";
const user = { id: "user-1", email: "lawyer@example.test" };
const session = { access_token: "server-only-token" };
const wordOrigin = "https://word.example.test";

describe("auth routes", () => {
  beforeEach(() => {
    process.env.FRONTEND_URL = origin;
    process.env.NODE_ENV = "production";
    delete process.env.WORD_ADDIN_URL;
    for (const key of [
      "SSO_ENABLED",
      "SSO_ALLOWED_DOMAINS",
      "SUPABASE_URL",
      "SUPABASE_PUBLIC_URL",
    ])
      delete process.env[key];
    createRequestSupabase.mockReset().mockReturnValue(authClient);
    clearRequestAuthCookies.mockReset();
    issueAuthHandoff.mockReset();
    consumeAuthHandoff.mockReset();
    reportError.mockClear();
    for (const method of Object.values(authClient.auth)) {
      if (typeof method === "function") method.mockReset();
    }
    for (const method of Object.values(authClient.auth.mfa)) {
      method.mockReset();
    }
    adminApi.updateUserById.mockReset();
  });

  it("rejects an auth mutation from an untrusted origin", async () => {
    const response = await request(app)
      .post("/auth/login")
      .set("Origin", "https://attacker.example")
      .send({ email: "lawyer@example.test", password: "correct horse" });

    expect(response.status).toBe(403);
    expect(response.body.code).toBe("untrusted_origin");
    expect(createRequestSupabase).not.toHaveBeenCalled();
  });

  it("establishes a server session without returning tokens", async () => {
    authClient.auth.signInWithPassword.mockResolvedValue({
      data: { user, session },
      error: null,
    });

    const response = await request(app)
      .post("/auth/login")
      .set("Origin", origin)
      .send({ email: user.email, password: "correct horse" });

    expect(response.status).toBe(200);
    expect(response.headers["cache-control"]).toBe("private, no-store");
    expect(response.body).toEqual({
      user: {
        id: user.id,
        email: user.email,
        pendingEmail: null,
        createdWithGoogle: false,
      },
    });
    expect(JSON.stringify(response.body)).not.toContain("server-only-token");
  });

  it("keeps OAuth redirects on the requesting client origin", async () => {
    authClient.auth.signInWithOAuth.mockResolvedValue({
      data: { url: "https://accounts.google.test/authorize" },
      error: null,
    });

    const response = await request(app)
      .post("/auth/oauth")
      .set("Origin", origin)
      .send({
        provider: "google",
        callbackPath: "/oauth-dialog.html",
        next: "//attacker.example/steal",
      });

    expect(response.status).toBe(200);
    expect(authClient.auth.signInWithOAuth).toHaveBeenCalledWith({
      provider: "google",
      options: {
        redirectTo:
          "https://app.example.test/oauth-dialog.html?next=%2Fonboarding%2Fprofile",
        skipBrowserRedirect: true,
      },
    });
  });

  it("sends the browser to Auth's public address when the server reaches it elsewhere", async () => {
    process.env.SUPABASE_URL = "http://gateway:8001";
    process.env.SUPABASE_PUBLIC_URL = "https://auth.example.test/";
    authClient.auth.signInWithOAuth.mockResolvedValue({
      data: {
        url: "http://gateway:8001/auth/v1/authorize?provider=google&code_challenge=abc&redirect_to=https%3A%2F%2Fapp.example.test%2Fauth%2Fcallback",
      },
      error: null,
    });

    const response = await request(app)
      .post("/auth/oauth")
      .set("Origin", origin)
      .send({ provider: "google" });

    expect(response.status).toBe(200);
    expect(response.body.url).toBe(
      "https://auth.example.test/auth/v1/authorize?provider=google&code_challenge=abc&redirect_to=https%3A%2F%2Fapp.example.test%2Fauth%2Fcallback",
    );
  });

  it("returns the Google start URL unchanged when no public Auth address is set", async () => {
    process.env.SUPABASE_URL = "https://project.supabase.co";
    const url = "https://project.supabase.co/auth/v1/authorize?provider=google";
    authClient.auth.signInWithOAuth.mockResolvedValue({ data: { url }, error: null });

    const response = await request(app)
      .post("/auth/oauth")
      .set("Origin", origin)
      .send({ provider: "google" });

    expect(response.body.url).toBe(url);
  });

  it("moves only URLs under the server's own Auth address", () => {
    const env = {
      SUPABASE_URL: "http://gateway:8001/",
      SUPABASE_PUBLIC_URL: "https://auth.example.test",
    };
    // A host that merely starts with the internal one is somewhere else.
    expect(browserAuthUrl("http://gateway:80010/auth/v1/authorize", env)).toBe(
      "http://gateway:80010/auth/v1/authorize",
    );
    expect(browserAuthUrl("https://accounts.google.test/authorize", env)).toBe(
      "https://accounts.google.test/authorize",
    );
    expect(browserAuthUrl("http://gateway:8001/auth/v1/authorize?x=1", env)).toBe(
      "https://auth.example.test/auth/v1/authorize?x=1",
    );
    expect(
      browserAuthUrl("http://gateway:8001/auth/v1/authorize", {
        ...env,
        SUPABASE_PUBLIC_URL: "not a url",
      }),
    ).toBe("http://gateway:8001/auth/v1/authorize");
  });

  it("matches the server's Auth address by origin, not by spelling", () => {
    // The client drops a default port when it builds the URL.
    expect(
      browserAuthUrl("https://auth.internal/auth/v1/authorize?code_challenge=abc", {
        SUPABASE_URL: "https://auth.internal:443",
        SUPABASE_PUBLIC_URL: "https://auth.example.test",
      }),
    ).toBe("https://auth.example.test/auth/v1/authorize?code_challenge=abc");
    // Both addresses may sit under a path.
    expect(
      browserAuthUrl("http://proxy:8001/internal/auth/v1/authorize?x=1", {
        SUPABASE_URL: "http://proxy:8001/internal/",
        SUPABASE_PUBLIC_URL: "https://example.test/supabase/",
      }),
    ).toBe("https://example.test/supabase/auth/v1/authorize?x=1");
    // A sibling path is not under the server's address.
    expect(
      browserAuthUrl("http://proxy:8001/internal-other/authorize", {
        SUPABASE_URL: "http://proxy:8001/internal",
        SUPABASE_PUBLIC_URL: "https://example.test",
      }),
    ).toBe("http://proxy:8001/internal-other/authorize");
    // Only http(s) addresses are used.
    expect(
      browserAuthUrl("http://gateway:8001/auth/v1/authorize", {
        SUPABASE_URL: "http://gateway:8001",
        SUPABASE_PUBLIC_URL: "javascript:alert(1)",
      }),
    ).toBe("http://gateway:8001/auth/v1/authorize");
  });

  it("disables SSO initiation by default", async () => {
    const response = await request(app)
      .post("/auth/oauth")
      .set("Origin", origin)
      .send({ provider: "sso", email: "lawyer@example.com" });
    expect(response.status).toBe(403);
    expect(createRequestSupabase).not.toHaveBeenCalled();
  });

  it("extracts a normalized email domain and uses the shared callback", async () => {
    process.env.SSO_ENABLED = "true";
    process.env.SSO_ALLOWED_DOMAINS = "example.com, other.example";
    authClient.auth.signInWithSSO.mockResolvedValue({
      data: { url: "https://idp.example/saml" },
      error: null,
    });
    const response = await request(app)
      .post("/auth/oauth")
      .set("Origin", origin)
      .send({
        provider: "sso",
        email: " Lawyer@Example.COM ",
        next: "//attacker.example",
        callbackPath: "https://attacker.example",
      });
    expect(response.body).toEqual({ url: "https://idp.example/saml" });
    expect(authClient.auth.signInWithSSO).toHaveBeenCalledWith({
      domain: "example.com",
      options: {
        redirectTo: `${origin}/auth/callback?next=%2Fonboarding%2Fprofile`,
        skipBrowserRedirect: true,
      },
    });
  });

  it("requires a company email and permits an allowed email domain", async () => {
    process.env.SSO_ENABLED = "true";
    const missing = await request(app)
      .post("/auth/oauth")
      .set("Origin", origin)
      .send({ provider: "sso" });
    expect(missing.body.code).toBe("invalid_request");
    process.env.SSO_ALLOWED_DOMAINS = "default.example,other.example";
    authClient.auth.signInWithSSO.mockResolvedValue({
      data: { url: "https://idp.example/saml" },
      error: null,
    });
    const response = await request(app)
      .post("/auth/oauth")
      .set("Origin", origin)
      .send({
        provider: "sso",
        email: " Lawyer@OTHER.EXAMPLE ",
        next: "/projects",
      });
    expect(response.status).toBe(200);
    expect(authClient.auth.signInWithSSO).toHaveBeenCalledWith(
      expect.objectContaining({
        domain: "other.example",
        options: expect.objectContaining({
          redirectTo: `${origin}/auth/callback?next=%2Fprojects`,
        }),
      }),
    );
  });

  it.each([
    "",
    "example.com",
    "https://example.com",
    "*.example.com",
    "user@example.com:443",
    "user@-bad.example",
    "user@example..com",
    123,
    null,
    `user@${"a".repeat(64)}.com`,
  ])("rejects invalid SSO email %s", async (email) => {
    process.env.SSO_ENABLED = "true";
    const response = await request(app)
      .post("/auth/oauth")
      .set("Origin", origin)
      .send({ provider: "sso", email });
    expect(response.status).toBe(400);
    expect(createRequestSupabase).not.toHaveBeenCalled();
  });

  it("enforces exact domain allowlisting and trusted origins", async () => {
    process.env.SSO_ENABLED = "true";
    process.env.SSO_ALLOWED_DOMAINS = "example.com";
    for (const email of [
      "lawyer@other.example",
      "lawyer@sub.example.com",
      "lawyer@example.com.evil.test",
    ]) {
      const response = await request(app)
        .post("/auth/oauth")
        .set("Origin", origin)
        .send({ provider: "sso", email });
      expect(response.body.code).toBe("sso_domain_not_allowed");
    }
    const response = await request(app)
      .post("/auth/oauth")
      .set("Origin", "https://attacker.example")
      .send({ provider: "sso", email: "lawyer@example.com" });
    expect(response.status).toBe(403);
    expect(createRequestSupabase).not.toHaveBeenCalled();
  });

  it("fails closed for an invalid domain allowlist", async () => {
    process.env.SSO_ENABLED = "true";
    process.env.SSO_ALLOWED_DOMAINS = "example.com,,other.example";
    const response = await request(app)
      .post("/auth/oauth")
      .set("Origin", origin)
      .send({ provider: "sso", email: "lawyer@example.com" });
    expect(response.status).toBe(500);
    expect(response.body.code).toBe("internal_error");
    expect(createRequestSupabase).not.toHaveBeenCalled();
  });

  it.each([400, 404, 429, 500])(
    "sanitizes provider errors (%s)",
    async (status) => {
      process.env.SSO_ENABLED = "true";
      authClient.auth.signInWithSSO.mockResolvedValue({
        data: null,
        error: { status, message: "private provider diagnostics" },
      });
      const response = await request(app)
        .post("/auth/oauth")
        .set("Origin", origin)
        .send({ provider: "sso", email: "lawyer@example.com" });
      expect(response.status).toBe(status < 500 ? 400 : 500);
      expect(response.text).not.toContain("private provider diagnostics");
    },
  );

  it("sanitizes thrown failures and missing redirects", async () => {
    process.env.SSO_ENABLED = "true";
    authClient.auth.signInWithSSO.mockRejectedValueOnce(
      new Error("private diagnostics"),
    );
    authClient.auth.signInWithSSO.mockResolvedValueOnce({
      data: {},
      error: null,
    });
    for (let i = 0; i < 2; i++) {
      const response = await request(app)
        .post("/auth/oauth")
        .set("Origin", origin)
        .send({ provider: "sso", email: "lawyer@example.com" });
      expect(response.status).toBe(500);
      expect(response.text).not.toContain("private diagnostics");
    }
  });

  it("translates a provider login failure into our own sentence", async () => {
    authClient.auth.signInWithPassword.mockResolvedValue({
      data: { user: null, session: null },
      error: {
        status: 400,
        code: "invalid_credentials",
        message: "Invalid login credentials (gotrue internal id 42)",
      },
    });

    const response = await request(app)
      .post("/auth/login")
      .set("Origin", origin)
      .send({ email: user.email, password: "wrong horse" });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      code: "invalid_credentials",
      detail: "The email or password is incorrect.",
    });
    expect(response.text).not.toContain("gotrue internal");
  });

  it("rejects an over-long password with a specific message before calling the provider", async () => {
    const response = await request(app)
      .patch("/auth/password")
      .set("Origin", origin)
      .send({ password: "x".repeat(73) });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      code: "password_too_long",
      detail: "Password must be at most 72 UTF-8 bytes. Accented characters and emoji can use more than one byte.",
    });
    expect(authClient.auth.updateUser).not.toHaveBeenCalled();
  });

  it("counts bcrypt's 72-byte limit in bytes, not characters", async () => {
    // 36 two-byte characters: 36 long by String.length, 72 bytes to bcrypt,
    // so this one is legal. A `.max(72)` on characters would instead let
    // its 37-character sibling through for GoTrue to reject.
    const atTheLimit = "é".repeat(36);
    const overTheLimit = "é".repeat(37);
    expect(atTheLimit.length).toBe(36);
    expect(passwordSchema.safeParse({ password: atTheLimit }).success).toBe(true);

    const response = await request(app)
      .patch("/auth/password")
      .set("Origin", origin)
      .send({ password: overTheLimit });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      code: "password_too_long",
      detail: "Password must be at most 72 UTF-8 bytes. Accented characters and emoji can use more than one byte.",
    });
    expect(authClient.auth.updateUser).not.toHaveBeenCalled();
  });

  it("refuses sign-up on a first-run deployment until email is configured", async () => {
    process.env.MIKE_FIRST_RUN_SETUP = "true";
    try {
      const response = await request(app)
        .post("/auth/signup")
        .set("Origin", origin)
        .send({ email: user.email });

      expect(response.status).toBe(403);
      expect(response.body).toEqual({
        code: "signup_email_not_configured",
        detail: expect.stringContaining("can't send confirmation emails"),
      });
      expect(authClient.auth.signUp).not.toHaveBeenCalled();
    } finally {
      delete process.env.MIKE_FIRST_RUN_SETUP;
    }
  });

  it("refuses a disposable address", async () => {
    const response = await request(app)
      .post("/auth/signup")
      .set("Origin", origin)
      .send({ email: "someone@euploading.com", password: "correct-horse-battery" });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      code: "disposable_email",
      detail: expect.stringContaining("disposable email addresses"),
    });
    expect(authClient.auth.signUp).not.toHaveBeenCalled();
  });

  it("signs up an ordinary address", async () => {
    authClient.auth.signUp.mockResolvedValue({
      data: { user: { id: "user-3", email: user.email }, session: null },
      error: null,
    });
    const response = await request(app)
      .post("/auth/signup")
      .set("Origin", origin)
      .send({ email: user.email, password: "correct-horse-battery" });

    expect(response.status).toBe(201);
    expect(authClient.auth.signUp).toHaveBeenCalledTimes(1);
  });

  describe("sign-up never takes a password (MIK-349)", () => {
    const pending = { id: "user-1", email: user.email, email_confirmed_at: null };

    beforeEach(() => {
      authClient.auth.signUp.mockResolvedValue({
        data: { user: pending, session: null },
        error: null,
      });
    });

    it("creates the pending account with a random password, not one the caller sent", async () => {
      const sent = "attacker-chosen-passphrase";

      const first = await request(app)
        .post("/auth/signup")
        .set("Origin", origin)
        .send({ email: user.email, password: sent });
      const second = await request(app)
        .post("/auth/signup")
        .set("Origin", origin)
        .send({ email: user.email });

      expect(first.status).toBe(201);
      expect(first.body.requiresEmailConfirmation).toBe(true);
      expect(first.text).not.toContain(sent);
      const [a, b] = authClient.auth.signUp.mock.calls.map(([args]) => args);
      expect(a.email).toBe(user.email);
      expect(a.password).not.toBe(sent);
      // 32 random bytes: long enough to be unguessable, within bcrypt's 72.
      expect(a.password).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(b.password).not.toBe(a.password);
      expect(second.status).toBe(201);
    });

    it("sends the confirmation link to the page that sets the password", async () => {
      await request(app)
        .post("/auth/signup")
        .set("Origin", origin)
        .send({ email: user.email, next: "/assistant" });

      const [{ options }] = authClient.auth.signUp.mock.calls[0];
      const link = new URL(options.emailRedirectTo);
      expect(link.origin).toBe(origin);
      expect(link.pathname).toBe("/auth/callback");
      expect(link.searchParams.get("next")).toBe("/signup/password");
    });

    it("marks the account as having no chosen password until one is set", async () => {
        await request(app)
          .post("/auth/signup")
          .set("Origin", origin)
          .send({ email: user.email });
        expect(authClient.auth.signUp.mock.calls[0][0].options.data).toEqual({
          password_pending: true,
        });

        authClient.auth.updateUser.mockResolvedValue({ data: { user }, error: null });
        const response = await request(app)
          .patch("/auth/password")
          .set("Origin", origin)
          .send({ password: "correct-horse-battery" });

        expect(response.status).toBe(200);
        expect(authClient.auth.updateUser).toHaveBeenCalledWith({
          password: "correct-horse-battery",
          data: { password_pending: false },
        });
    });

    it("changes no existing account: it makes no admin call at all", async () => {
      await request(app)
        .post("/auth/signup")
        .set("Origin", origin)
        .send({ email: user.email });

      expect(adminApi.updateUserById).not.toHaveBeenCalled();
    });
  });

  it("names a too-short password on password update", async () => {
    const response = await request(app)
      .patch("/auth/password")
      .set("Origin", origin)
      .send({ password: "short" });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      code: "password_too_short",
      detail: "Password must be at least 10 characters.",
    });
  });

  // Sign-in must accept any password the account might already have: one
  // set under main's old 8-character rule, one set before GoTrue began
  // refusing >72 bytes (bcrypt compared only the first 72), or one created
  // through the Supabase dashboard/admin API, which skip our forms. The
  // provider is the only judge of whether it matches.
  it.each([
    ["an 8-character password set under the old rule", "eightch8"],
    ["a 1-character password created by an admin", "x"],
    ["an 80-byte ASCII password set before the 72-byte cap", "a".repeat(80)],
    ["a 19-emoji (76-byte) password", "\u{1F600}".repeat(19)],
  ])("lets sign-in through with %s", async (_label, password) => {
    authClient.auth.signInWithPassword.mockResolvedValue({
      data: { user, session },
      error: null,
    });

    const response = await request(app)
      .post("/auth/login")
      .set("Origin", origin)
      .send({ email: user.email, password });

    expect(response.status).toBe(200);
    expect(authClient.auth.signInWithPassword).toHaveBeenCalledWith(
      expect.objectContaining({ password }),
    );
  });

  // bcrypt counts bytes. Each row is exactly 72 bytes (legal) and its
  // one-more sibling (illegal), across 1-, 2-, 3- and 4-byte UTF-8.
  it.each([
    ["ASCII", "a", 72],
    ["2-byte Latin (é)", "é", 36],
    ["3-byte CJK (密)", "密", 24],
    ["4-byte emoji (😀), 2 UTF-16 units each", "\u{1F600}", 18],
  ])("puts the sign-up byte boundary at 72 for %s", (_label, unit, count) => {
    const atLimit = unit.repeat(count);
    const overLimit = unit.repeat(count + 1);
    expect(Buffer.byteLength(atLimit, "utf8")).toBe(72);
    expect(
      signupSchema.safeParse({ email: user.email, password: atLimit }).success,
    ).toBe(true);
    const over = signupSchema.safeParse({ email: user.email, password: overLimit });
    expect(over.success).toBe(false);
    expect(over.error?.issues[0]?.code).toBe("too_big");
  });

  it("counts a decomposed accent (e + U+0301) as the 3 bytes it is", () => {
    // Looks like 24 "é" but is 24 × (1 + 2) = 72 bytes; one more is 75.
    const decomposed = "é";
    expect(
      signupSchema.safeParse({ email: user.email, password: decomposed.repeat(24) })
        .success,
    ).toBe(true);
    expect(
      signupSchema.safeParse({ email: user.email, password: decomposed.repeat(25) })
        .success,
    ).toBe(false);
  });

  it("does not reveal whether a password-reset email exists", async () => {
    authClient.auth.resetPasswordForEmail.mockRejectedValue(
      new Error("account not found"),
    );

    const response = await request(app)
      .post("/auth/password-reset")
      .set("Origin", origin)
      .send({ email: "unknown@example.test" });

    expect(response.status).toBe(204);
    expect(response.text).toBe("");
  });

  it("always clears local cookies during logout", async () => {
    authClient.auth.signOut.mockRejectedValue(
      new Error("upstream unavailable"),
    );

    const response = await request(app)
      .post("/auth/logout")
      .set("Origin", origin)
      .send({ scope: "local" });

    expect(response.status).toBe(204);
    expect(clearRequestAuthCookies).toHaveBeenCalledTimes(1);
  });

  it("reports the failed upstream sign-out as a warning without changing the response", async () => {
    const cause = new Error("upstream unavailable");
    authClient.auth.signOut.mockRejectedValue(cause);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    const response = await request(app)
      .post("/auth/logout")
      .set("Origin", origin)
      .send({ scope: "local" });

    expect(response.status).toBe(204);
    expect(reportError).toHaveBeenCalledOnce();
    const [failure, context] = reportError.mock.calls[0] as unknown as [
      AppError,
      { level?: string },
    ];
    expect(failure).toBeInstanceOf(AppError);
    expect(failure.kind).toBe("auth.supabase_unavailable");
    expect(failure.cause).toBe(cause);
    expect(context.level).toBe("warning");
    // The log line carries the reported object, so the console bridge files
    // nothing twice.
    expect(consoleError).toHaveBeenCalledWith(
      "[auth/logout] upstream sign-out failed",
      failure,
    );
    consoleError.mockRestore();
  });

  // auth-js returns a failed revoke as { error } and does not throw.
  it("reports a sign-out that Auth answered with an error, not only one that threw", async () => {
    const cause = Object.assign(new Error("upstream unavailable"), { status: 503 });
    authClient.auth.signOut.mockResolvedValue({ error: cause });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    const response = await request(app)
      .post("/auth/logout")
      .set("Origin", origin)
      .send({ scope: "local" });

    expect(response.status).toBe(204);
    expect(clearRequestAuthCookies).toHaveBeenCalledTimes(1);
    expect(reportError).toHaveBeenCalledOnce();
    expect((reportError.mock.calls[0][0] as AppError).cause).toBe(cause);
    consoleError.mockRestore();
  });

  it.each(["resolved", "rejected"])("does not report success for a sign-out everywhere whose revoke %s with an error", async (mode) => {
    const cause = new Error("upstream unavailable");
    if (mode === "resolved") authClient.auth.signOut.mockResolvedValue({ error: cause });
    else authClient.auth.signOut.mockRejectedValue(cause);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    const response = await request(app)
      .post("/auth/logout")
      .set("Origin", origin)
      .send({ scope: "global" });

    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      code: "upstream_unavailable",
      detail: "You are signed out on this device, but your other sessions could not be ended. Try again in a few minutes.",
    });
    // This browser is signed out either way.
    expect(clearRequestAuthCookies).toHaveBeenCalledTimes(1);
    expect(reportError).toHaveBeenCalledOnce();
    consoleError.mockRestore();
  });

  // The built-in sign-in's answer to a session that has only given the password.
  it("leaves the browser signed in when a sign-out everywhere takes the authenticator first", async () => {
    authClient.auth.signOut.mockResolvedValue({ error: Object.assign(new Error("refused"), { status: 403, code: "insufficient_aal" }) });

    const response = await request(app)
      .post("/auth/logout")
      .set("Origin", origin)
      .send({ scope: "global" });

    expect(response.status).toBe(403);
    expect(response.body).toEqual({ code: "insufficient_aal", detail: "Verify with your authenticator app to continue." });
    expect(clearRequestAuthCookies).not.toHaveBeenCalled();
    // A refusal is not an outage.
    expect(reportError).not.toHaveBeenCalled();
  });

  it("answers 204 for a sign-out everywhere that Auth accepted", async () => {
    authClient.auth.signOut.mockResolvedValue({ error: null });

    const response = await request(app)
      .post("/auth/logout")
      .set("Origin", origin)
      .send({ scope: "global" });

    expect(response.status).toBe(204);
    expect(authClient.auth.signOut).toHaveBeenCalledWith({ scope: "global" });
    expect(reportError).not.toHaveBeenCalled();
  });

  describe("password change with sign-out", () => {
    const changed = { id: "user-1", email: "person@example.test" };
    beforeEach(() => {
      authClient.auth.getUser.mockResolvedValue({ data: { user: changed }, error: null });
      authClient.auth.updateUser.mockResolvedValue({ data: { user: changed }, error: null });
    });

    it("says the other sessions were ended when Auth revoked them", async () => {
      authClient.auth.signOut.mockResolvedValue({ error: null });

      const response = await request(app)
        .patch("/auth/password")
        .set("Origin", origin)
        .send({ password: "correct-horse-battery", signOut: true });

      expect(response.status).toBe(200);
      expect(response.body.sessionsRevoked).toBe(true);
      expect(authClient.auth.signOut).toHaveBeenCalledWith({ scope: "global" });
      expect(clearRequestAuthCookies).toHaveBeenCalledTimes(1);
    });

    it.each(["resolved", "rejected"])("says they were not when the revoke %s with an error, and still changes the password", async (mode) => {
      const cause = new Error("upstream unavailable");
      if (mode === "resolved") authClient.auth.signOut.mockResolvedValue({ error: cause });
      else authClient.auth.signOut.mockRejectedValue(cause);
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

      const response = await request(app)
        .patch("/auth/password")
        .set("Origin", origin)
        .send({ password: "correct-horse-battery", signOut: true });

      expect(response.status).toBe(200);
      expect(response.body.sessionsRevoked).toBe(false);
      expect(clearRequestAuthCookies).toHaveBeenCalledTimes(1);
      expect(reportError).toHaveBeenCalledOnce();
      consoleError.mockRestore();
    });

    it("sends no sessionsRevoked when no sign-out was asked for", async () => {
      const response = await request(app)
        .patch("/auth/password")
        .set("Origin", origin)
        .send({ password: "correct-horse-battery" });

      expect(response.status).toBe(200);
      expect(response.body).not.toHaveProperty("sessionsRevoked");
      expect(authClient.auth.signOut).not.toHaveBeenCalled();
    });
  });

  it.each(["resolved", "rejected"])("reports a %s password-reset failure while keeping the indistinguishable 204", async (mode) => {
    const cause = new Error("mailer unavailable");
    if (mode === "resolved") authClient.auth.resetPasswordForEmail.mockResolvedValue({ data: {}, error: cause });
    else authClient.auth.resetPasswordForEmail.mockRejectedValue(cause);

    const response = await request(app)
      .post("/auth/password-reset")
      .set("Origin", origin)
      .send({ email: "unknown@example.test" });

    expect(response.status).toBe(204);
    expect(response.text).toBe("");
    expect(reportError).toHaveBeenCalledOnce();
    const [failure, context] = reportError.mock.calls[0] as unknown as [
      AppError,
      { level?: string },
    ];
    expect(failure.kind).toBe("auth.password_reset_failed");
    expect(failure.cause).toBe(cause);
    expect(context.level).toBe("warning");
  });

  it("does not report a successful password-reset response", async () => {
    authClient.auth.resetPasswordForEmail.mockResolvedValue({ data: {}, error: null });
    const response = await request(app).post("/auth/password-reset").set("Origin", origin).send({ email: "unknown@example.test" });
    expect(response.status).toBe(204);
    expect(reportError).not.toHaveBeenCalled();
  });

  it("keeps the thrown SSO failure as the cause of the one reported event", async () => {
    process.env.SSO_ENABLED = "true";
    const cause = new Error("private diagnostics");
    authClient.auth.signInWithSSO.mockRejectedValueOnce(cause);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    const response = await request(app)
      .post("/auth/oauth")
      .set("Origin", origin)
      .send({ provider: "sso", email: "lawyer@example.com" });

    expect(response.status).toBe(500);
    expect(response.text).not.toContain("private diagnostics");
    expect(reportError).toHaveBeenCalledOnce();
    const [failure] = reportError.mock.calls[0] as unknown as [AppError];
    expect(failure).toBeInstanceOf(AppError);
    expect(failure.kind).toBe("auth.sso_failed");
    expect(failure.cause).toBe(cause);
    consoleError.mockRestore();
  });

  it.each([
    [
      "/auth/mfa/verify",
      "verify",
      { challengeId: "22222222-2222-4222-8222-222222222222" },
    ],
    ["/auth/mfa/challenge-and-verify", "challengeAndVerify", {}],
  ] as const)(
    "does not expose tokens from %s",
    async (path, method, extraBody) => {
      authClient.auth.mfa[method].mockResolvedValue({
        data: {
          access_token: "mfa-access-token",
          refresh_token: "mfa-refresh-token",
          user,
        },
        error: null,
      });

      const response = await request(app)
        .post(path)
        .set("Origin", origin)
        .send({
          factorId: "11111111-1111-4111-8111-111111111111",
          code: "123456",
          ...extraBody,
        });

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        user: {
          id: user.id,
          email: user.email,
          pendingEmail: null,
          createdWithGoogle: false,
        },
      });
      expect(JSON.stringify(response.body)).not.toContain("mfa-access-token");
      expect(JSON.stringify(response.body)).not.toContain("mfa-refresh-token");
    },
  );

  it("exchanges Word OAuth sessions for an opaque handoff ticket", async () => {
    process.env.WORD_ADDIN_URL = wordOrigin;
    authClient.auth.exchangeCodeForSession.mockResolvedValue({
      data: { user, session },
      error: null,
    });
    issueAuthHandoff.mockResolvedValue("a".repeat(43));

    const response = await request(app)
      .post("/auth/exchange")
      .set("Origin", wordOrigin)
      .send({ code: "oauth-code", handoffRequestId: "request-id-123456" });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ handoffTicket: "a".repeat(43) });
    expect(JSON.stringify(response.body)).not.toContain("server-only-token");
    expect(issueAuthHandoff).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: user.id,
        requestId: "request-id-123456",
        origin: wordOrigin,
        session,
      }),
    );
  });

  it("redeems a Word handoff into an HttpOnly session without returning tokens", async () => {
    process.env.WORD_ADDIN_URL = wordOrigin;
    consumeAuthHandoff.mockResolvedValue({
      userId: user.id,
      accessToken: "handoff-access-token",
      refreshToken: "handoff-refresh-token",
    });
    authClient.auth.setSession.mockResolvedValue({
      data: { user, session },
      error: null,
    });

    const response = await request(app)
      .post("/auth/handoff")
      .set("Origin", wordOrigin)
      .send({ ticket: "b".repeat(43), requestId: "request-id-123456" });

    expect(response.status).toBe(200);
    expect(authClient.auth.setSession).toHaveBeenCalledWith({
      access_token: "handoff-access-token",
      refresh_token: "handoff-refresh-token",
    });
    expect(response.body).toEqual({
      user: {
        id: user.id,
        email: user.email,
        pendingEmail: null,
        createdWithGoogle: false,
      },
    });
    expect(JSON.stringify(response.body)).not.toContain("handoff-access-token");
    expect(JSON.stringify(response.body)).not.toContain(
      "handoff-refresh-token",
    );
  });
});
