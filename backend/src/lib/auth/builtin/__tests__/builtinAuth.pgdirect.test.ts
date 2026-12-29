import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Browser, builtinSession, createAccount, startAuthApp, type AuthApp } from "../../../../__tests__/helpers/authApp";
import { startSmtpSink, type SmtpSink } from "../../../../__tests__/helpers/smtpSink";
import { totpCode, totpStep } from "../../../../__tests__/helpers/totp";
import { openPostgresDb } from "../../../db/postgres";
import { createAdminAuth } from "../../admin";
import { authDriver } from "../../driver";
import { finishSignInMail, verifySignIn } from "../../session";
import { verifyAuth } from "../../verify";
import { sealedToken } from "../betterAuth";
import * as operator from "../operator";

// What only the built-in sign-in promises, asked of the application itself with
// Better Auth, a real database and a mail server that keeps what it is given
// (scripts/test-pg-direct-stack.sh). What it shares with Supabase Auth is in
// ../../__tests__/authContract.supabase.test.ts.
const ready = authDriver() === "builtin" && process.env.SUPABASE_TEST_DB_URL;

const PASSWORD = "a long enough password";
const NEW_PASSWORD = "a different long password";
const address = (name: string) => `${name}-${randomUUID().slice(0, 8)}@example.test`;
const CONFIRM = "Confirm your email address";
const RESET = "Reset your Mike password";
const CHANGE = "Confirm your new email address";
const HELD = "Your Mike account is not confirmed yet";

(ready ? describe : describe.skip)("the built-in sign-in", () => {
  let app: AuthApp;
  let sink: SmtpSink;
  let owner: Client;
  let refusing = false;
  const storage = mkdtempSync(path.join(tmpdir(), "mike-builtin-auth-"));
  beforeAll(async () => {
    sink = await startSmtpSink({ refuse: () => refusing });
    app = await startAuthApp({
      SMTP_HOST: "127.0.0.1", SMTP_PORT: String(sink.port), SMTP_TLS: "none", SMTP_FROM: "Mike <mike@example.test>",
      // Neither opens anything by itself: there are accounts, and no company login.
      MIKE_FIRST_RUN_SETUP: "true", SSO_ENABLED: "true",
      RATE_LIMIT_AUTH_MAIL_RECIPIENT_MAX_PER_HOUR: "4", STORAGE_DRIVER: "fs", STORAGE_FS_ROOT: storage,
    });
    owner = new Client({ connectionString: process.env.SUPABASE_TEST_DB_URL });
    await owner.connect();
  }, 60_000);
  afterAll(async () => {
    await owner?.end();
    await app?.close();
    await sink?.close();
    rmSync(storage, { recursive: true, force: true });
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    refusing = false;
    await finishSignInMail();
  });

  const browser = () => new Browser(app.url);
  const bearer = (token: string) => browser().request("GET", "/user/profile", undefined, { Authorization: `Bearer ${token}` });
  const code = ({ status, body }: { status: number; body: any }) => ({ status, code: body?.code });
  const spent = { status: 403, code: "otp_expired" };
  const tokenIn = async (email: string, subject: string) => (await sink.waitFor(email, subject)).token!;
  const mailTo = async (email: string) => {
    await finishSignInMail();
    return sink.messages.filter(({ to }) => to.includes(email));
  };
  const reset = (token: string, password = NEW_PASSWORD) => browser().post("/auth/password-reset/confirm", { token, password });
  const askChange = (own: Browser, email: string) => own.patch("/auth/email", { email, currentPassword: PASSWORD });
  const confirmChange = (own: Browser, token: string) => own.post("/auth/email/confirm", { token });
  const user = async (own: Browser) => (await own.get("/auth/session")).body.user;
  async function person(name: string) {
    const email = address(name);
    const id = await createAccount(email, PASSWORD);
    const own = browser();
    expect((await own.signIn(email, PASSWORD)).status).toBe(200);
    return { id, email, own };
  }
  async function authenticator(own: Browser) {
    const { id: factorId, totp } = (await own.post("/auth/mfa/enroll", { friendlyName: "Phone", currentPassword: PASSWORD })).body;
    const give = (who: Browser, ahead = 0) => who.post("/auth/mfa/challenge-and-verify", { factorId, code: totpCode(totp.secret, totpStep() + ahead) });
    return { factorId: factorId as string, secret: totp.secret as string, give };
  }

  // --- What Better Auth leaves open, closed here ----------------------------

  describe("session tokens", () => {
    it("are not in the database, and what is there signs nobody in", async () => {
      const { id, own } = await person("ada");
      const { token } = builtinSession(own);
      expect((await bearer(token)).status).toBe(200);
      const everything = JSON.stringify(await app.sql("select to_jsonb(s) from auth.sessions s where user_id = $1", [id]));
      expect(everything).not.toContain(token);
      const [{ token: stored }] = await app.sql("select token from auth.sessions where user_id = $1", [id]);
      expect(stored).toBe(sealedToken(token));
      expect((await bearer(stored as string)).status).toBe(401);
      const thief = browser();
      thief.cookies.set(builtinSession(own).name, stored as string);
      expect(await thief.signedIn()).toBe(false);
    });

    it("cannot be made up by whoever can write to the database", async () => {
      const { id } = await person("bea");
      const planted = randomUUID().replaceAll("-", "");
      await app.sql("insert into auth.sessions (user_id, token, expires_at) values ($1, $2, now() + interval '1 day')", [id, planted]);
      expect((await bearer(planted)).status).toBe(401);
      // Nor can a link.
      await app.sql("insert into auth.verifications (identifier, value, expires_at) values ($1, $2, now() + interval '1 day')", [`reset-password:${planted}`, id]);
      expect(code(await reset(planted))).toEqual(spent);
    });

    it("stop working with another AUTH_SESSION_SECRET, and when unused for a month", async () => {
      const { id, own } = await person("cal");
      vi.stubEnv("AUTH_SESSION_SECRET", "another-session-secret-0123456789-abcdefghij");
      expect(await own.copy().signedIn()).toBe(false);
      vi.unstubAllEnvs();
      expect(await own.signedIn()).toBe(true);
      // Using it moves its end forward again.
      await app.sql("update auth.sessions set expires_at = now() + interval '1 day' where user_id = $1", [id]);
      expect(await own.signedIn()).toBe(true);
      const [{ days }] = await app.sql("select extract(day from expires_at - now())::int as days from auth.sessions where user_id = $1", [id]);
      expect(days).toBeGreaterThanOrEqual(29);
      await app.sql("update auth.sessions set expires_at = now() - interval '1 second' where user_id = $1", [id]);
      expect(await own.signedIn()).toBe(false);
    });

    it("end a month after they began, however much they are used", async () => {
      const { id, email, own } = await person("dee");
      await app.sql("update auth.sessions set created_at = now() - interval '29 days' where user_id = $1", [id]);
      expect(await own.signedIn()).toBe(true);
      await app.sql("update auth.sessions set created_at = now() - interval '31 days' where user_id = $1", [id]);
      // Still far from unused, and the operator can give it longer.
      vi.stubEnv("AUTH_SESSION_MAX_DAYS", "60");
      expect(await own.signedIn()).toBe(true);
      vi.unstubAllEnvs();
      expect(await own.signedIn()).toBe(false);
      expect(await app.sql("select id from auth.sessions where user_id = $1", [id])).toEqual([]);
      // Logging in again is all it takes.
      expect((await own.signIn(email, PASSWORD)).status).toBe(200);
      expect(await own.signedIn()).toBe(true);
    });
  });

  describe("an authenticator's code", () => {
    it("is taken once", async () => {
      const { email, own } = await person("dot");
      const { give } = await authenticator(own);
      expect((await give(own)).status).toBe(200);
      const other = browser();
      await other.signIn(email, PASSWORD);
      expect(code(await give(other))).toEqual({ status: 422, code: "mfa_verification_failed" });
      expect((await other.get("/auth/mfa/assurance")).body.currentLevel).toBe("aal1");
      expect((await give(other, 1)).status).toBe(200);
    });

    it("is taken once however many send it together", async () => {
      const { email, own } = await person("eve");
      const { give } = await authenticator(own);
      await give(own);
      const others = await Promise.all(Array.from({ length: 5 }, async () => {
        const other = browser();
        await other.signIn(email, PASSWORD);
        return other;
      }));
      const statuses = await Promise.all(others.map(async (other) => (await give(other, 1)).status));
      expect(statuses.filter((status) => status === 200)).toHaveLength(1);
      const levels = await Promise.all(others.map(async (other) => (await other.get("/auth/mfa/assurance")).body?.currentLevel));
      expect(levels.filter((level) => level === "aal2")).toHaveLength(1);
    });

    it("is worth nothing to a session copied before it", async () => {
      const { own } = await person("fay");
      const copy = own.copy();
      const { give } = await authenticator(own);
      await give(own);
      expect(await copy.signedIn()).toBe(false);
      expect(await own.signedIn()).toBe(true);
    });

    it("can be guessed ten times, in all of the account's sessions together", async () => {
      const { email, own } = await person("gil");
      const { factorId, give } = await authenticator(own);
      await give(own);
      const other = browser();
      await other.signIn(email, PASSWORD);
      for (let i = 0; i < 10; i += 1) {
        expect((await (i % 2 ? own : other).post("/auth/mfa/challenge-and-verify", { factorId, code: "000000" })).status).toBe(422);
      }
      expect((await give(other, 1)).status).toBe(429);
    });

    it("has a secret the database cannot read, and one authenticator for each account", async () => {
      const { id, own } = await person("hal");
      const { secret, give } = await authenticator(own);
      const [{ row }] = await app.sql("select to_jsonb(f)::text as row from auth.two_factors f where user_id = $1", [id]);
      expect(row).not.toContain(secret);
      await give(own);
      expect(code(await own.post("/auth/mfa/enroll", { friendlyName: "Another", currentPassword: PASSWORD })))
        .toEqual({ status: 422, code: "too_many_enrolled_mfa_factors" });
    });
  });

  describe("a change of address", () => {
    it("is made when its new mailbox is proved, once, and moves nothing before", async () => {
      const { email, own } = await person("ida");
      const next = address("ida-new");
      expect((await askChange(own, next)).status).toBe(200);
      expect(await user(own)).toMatchObject({ email, pendingEmail: next });
      expect(await mailTo(email)).toMatchObject([{ subject: "A change of your Mike email address was requested" }]);
      const token = await tokenIn(next, CHANGE);
      expect((await confirmChange(own, token)).status).toBe(200);
      expect(await user(own)).toMatchObject({ email: next, pendingEmail: null });
      expect(code(await confirmChange(own, token))).toEqual(spent);
      expect((await browser().signIn(next, PASSWORD)).status).toBe(200);
    });

    it("is cancelled by a new password, by another one, and by an operator", async () => {
      const { email, own } = await person("jan");
      const [first, second, third] = [address("one"), address("two"), address("three")];
      await askChange(own, first);
      const old = await tokenIn(first, CHANGE);
      await askChange(own, second);
      const newer = await tokenIn(second, CHANGE);
      expect(code(await confirmChange(own, old))).toEqual(spent);

      expect((await own.patch("/auth/password", { password: NEW_PASSWORD, currentPassword: PASSWORD })).status).toBe(200);
      expect(code(await confirmChange(own, newer))).toEqual(spent);
      expect(await user(own)).toMatchObject({ email, pendingEmail: null });

      await own.patch("/auth/email", { email: third, currentPassword: NEW_PASSWORD });
      const last = await tokenIn(third, CHANGE);
      await operator.setConfirmed(owner, email, false);
      expect(code(await confirmChange(own, last))).toEqual(spent);
    });

    it("is only for the account that asked, and asks for its password and its code", async () => {
      const [kim, lou] = [await person("kim"), await person("lou")];
      const next = address("kim-new");
      expect((await kim.own.patch("/auth/email", { email: next })).body.code).toBe("current_password_required");
      expect((await kim.own.patch("/auth/email", { email: next, currentPassword: "not the password" })).body.code).toBe("current_password_incorrect");
      await askChange(kim.own, next);
      const token = await tokenIn(next, CHANGE);
      expect(code(await confirmChange(lou.own, token))).toEqual(spent);
      expect((await confirmChange(browser(), token)).status).toBe(401);
      expect((await confirmChange(kim.own, token)).status).toBe(200);
      const { give } = await authenticator(kim.own);
      await give(kim.own);
      const again = browser();
      await again.signIn(next, PASSWORD);
      expect((await askChange(again, address("x"))).body.code).toBe("insufficient_aal");
    });

    it("says that an address is taken only to its mailbox", async () => {
      const [mia, ned] = [await person("mia"), await person("ned")];
      const answer = await askChange(mia.own, ned.email);
      expect(answer.status).toBe(200);
      expect(answer.body.user.pendingEmail).toBe(ned.email);
      expect((await mailTo(ned.email)).map(({ subject }) => subject)).toEqual(["Your email address already has a Mike account"]);
    });

    it("is refused once the account has asked to be deleted", async () => {
      const { id, email, own } = await person("oda");
      const next = address("oda-new");
      await askChange(own, next);
      const token = await tokenIn(next, CHANGE);
      await app.sql("insert into auth.account_deletions (job_id, user_id) values (gen_random_uuid(), $1)", [id]);
      expect((await confirmChange(own, token)).status).toBe(403);
      expect((await app.sql("select email from auth.users where id = $1", [id]))[0].email).toBe(email);
    });
  });

  // --- Mailed links -----------------------------------------------------------

  it("makes an account whose address is proved: sign up, open the link, choose a password", async () => {
    const email = address("pam");
    expect((await browser().post("/auth/signup", { email })).status).toBeLessThan(300);
    const token = await tokenIn(email, CONFIRM);
    expect(JSON.stringify(await app.sql("select to_jsonb(v) from auth.verifications v"))).not.toContain(token);
    const own = browser();
    const done = await own.post("/auth/signup/confirm", { token, password: PASSWORD });
    expect(done.status).toBe(200);
    expect(await user(own)).toMatchObject({ email });
    const [row] = await app.sql(
      `select u.email_confirmed_at is not null as confirmed, u.pending_sign_up as pending, u.encrypted_password as marker, p.email
       from auth.users u join public.user_profiles p on p.user_id = u.id where u.email = $1`, [email]);
    expect(row).toEqual({ confirmed: true, pending: false, marker: "set", email });
    expect(code(await browser().post("/auth/signup/confirm", { token, password: NEW_PASSWORD }))).toEqual(spent);
  });

  it("answers alike whether or not an address has an account", async () => {
    const { email } = await person("quy");
    const ask = async (route: string, to: string) => {
      const { status, body } = await browser().post(route, { email: to });
      return { status, body: JSON.stringify(body)?.replaceAll(to, "").replace(/[0-9a-f-]{36}/g, "") };
    };
    for (const route of ["/auth/signup", "/auth/password-reset"]) expect(await ask(route, email)).toEqual(await ask(route, address("nobody")));
    expect((await mailTo(email)).map(({ subject }) => subject).sort()).toEqual([RESET, "You already have a Mike account"].sort());
  });

  it("resets a password by a link that works once, and puts everybody out", async () => {
    const { email, own } = await person("ray");
    await browser().post("/auth/password-reset", { email });
    const first = await tokenIn(email, RESET);
    const statuses = await Promise.all(Array.from({ length: 4 }, async () => (await reset(first)).status));
    expect(statuses.filter((status) => status < 300)).toHaveLength(1);
    expect(await own.signedIn()).toBe(false);
    expect((await browser().signIn(email, PASSWORD)).status).toBe(400);
    expect((await browser().signIn(email, NEW_PASSWORD)).status).toBe(200);
  });

  it("does not let a reset stand in for the authenticator", async () => {
    const { email, own } = await person("sue");
    const { give } = await authenticator(own);
    await give(own);
    await browser().post("/auth/password-reset", { email });
    expect((await reset(await tokenIn(email, RESET))).status).toBeLessThan(300);
    const after = browser();
    await after.signIn(email, NEW_PASSWORD);
    expect((await after.get("/auth/mfa/assurance")).body).toMatchObject({ currentLevel: "aal1", nextLevel: "aal2" });
  });

  it("takes a link only in time, and keeps the last that arrived when the next cannot be sent", async () => {
    const { email } = await person("tom");
    await browser().post("/auth/password-reset", { email });
    const token = await tokenIn(email, RESET);
    refusing = true;
    await browser().post("/auth/password-reset", { email });
    await finishSignInMail();
    refusing = false;
    await app.sql("update auth.verifications set expires_at = expires_at - interval '1 day'");
    expect(code(await reset(token))).toEqual(spent);
    await browser().post("/auth/password-reset", { email });
    await finishSignInMail();
    const sent = (await mailTo(email)).filter(({ subject }) => subject === RESET);
    expect((await reset(sent.at(-1)!.token!)).status).toBeLessThan(300);
  });

  it("mails an address only so often, and still answers alike", async () => {
    const { email } = await person("una");
    const statuses: number[] = [];
    for (let i = 0; i < 6; i += 1) statuses.push((await browser().post("/auth/password-reset", { email })).status);
    expect(new Set(statuses).size).toBe(1);
    expect(await mailTo(email)).toHaveLength(4);
  });

  it("gives an account nobody confirmed to nobody but its operator's word", async () => {
    const email = address("val");
    await createAccount(email, PASSWORD, false);
    expect(code(await browser().signIn(email, PASSWORD))).toEqual({ status: 403, code: "account_not_confirmed" });
    expect((await browser().signIn(email, "not the password")).body.code).toBe("invalid_credentials");
    await browser().post("/auth/signup", { email });
    await browser().post("/auth/password-reset", { email });
    const messages = await mailTo(email);
    expect(messages.map(({ subject }) => subject)).toEqual([HELD, HELD]);
    expect(messages.some(({ token }) => token)).toBe(false);
    await operator.setConfirmed(owner, email, true);
    expect((await browser().signIn(email, PASSWORD)).status).toBe(200);
  });

  it("does not let a sign-up nobody confirmed keep an address from its owner", async () => {
    const { own } = await person("wes");
    const wanted = address("wanted");
    await browser().post("/auth/signup", { email: wanted });
    await tokenIn(wanted, CONFIRM);
    await askChange(own, wanted);
    expect((await confirmChange(own, await tokenIn(wanted, CHANGE))).status).toBe(200);
    expect(await user(own)).toMatchObject({ email: wanted });
  });

  // --- Passwords ---------------------------------------------------------------

  it("allows ten wrong passwords, at the login page and inside a session", async () => {
    const { email, own } = await person("xan");
    const wrong = () => own.patch("/auth/password", { password: NEW_PASSWORD, currentPassword: "not the password" });
    for (let i = 0; i < 10; i += 1) expect((await wrong()).body.code).toBe("current_password_incorrect");
    expect((await own.patch("/auth/password", { password: NEW_PASSWORD, currentPassword: PASSWORD })).status).toBe(429);
    for (let i = 0; i < 10; i += 1) expect((await browser().signIn(email, "not the password")).status).toBe(400);
    expect((await browser().signIn(email, PASSWORD)).status).toBe(429);
  });

  it("keeps no password that could be read", async () => {
    const { id } = await person("yan");
    const [{ row }] = await app.sql("select to_jsonb(a)::text || to_jsonb(u)::text as row from auth.accounts a join auth.users u on u.id = a.user_id where u.id = $1", [id]);
    expect(row).not.toContain(PASSWORD);
  });

  it("begins no session with a password that is changed while it is checked", async () => {
    const { own, email, id } = await person("wes");
    const owner = new Client({ connectionString: process.env.SUPABASE_TEST_DB_URL });
    await owner.connect();
    try {
      // The change has ended the sessions there were, and is not committed yet.
      await owner.query("begin");
      await owner.query("update auth.accounts set password = password || '0' where user_id = $1", [id]);
      const login = browser().signIn(email, PASSWORD);
      await vi.waitFor(async () => expect(await app.sql(
        "select 1 from pg_stat_activity where usename = 'mike_auth' and wait_event_type = 'Lock'")).not.toHaveLength(0), 5_000);
      await owner.query("commit");
      expect(code(await login)).toEqual({ status: 400, code: "invalid_credentials" });
      expect(await app.sql("select 1 from auth.sessions where user_id = $1", [id])).toHaveLength(0);
      expect(await own.signedIn()).toBe(false);
    } finally {
      await owner.end();
    }
  });

  it("survives a connection that is lost while Better Auth has it", async () => {
    const { lend, close } = openPostgresDb({ connectionString: process.env.MIKE_AUTH_DATABASE_URL!, poolMax: 1 }, "unchecked");
    try {
      const lent = await lend();
      const { rows: [{ pid }] } = await lent.query<{ pid: number }>("select pg_backend_pid() as pid");
      await app.sql("select pg_terminate_backend($1)", [pid]);
      // Idle in the borrower's hands: nothing but the pool could hear of it. Unheard, it ends the process.
      await new Promise((resolve) => setTimeout(resolve, 200));
      lent.release();
      const next = await lend();
      expect((await next.query<{ one: number }>("select 1 as one")).rows).toEqual([{ one: 1 }]);
      next.release();
    } finally {
      await close();
    }
  });

  it("does not take a database that is away for a session that is over", async () => {
    const { own } = await person("zoe");
    const before = new Map(own.cookies);
    // Every sign-in connection gone, and no new one let in.
    await app.sql("alter role mike_auth connection limit 0");
    try {
      await app.sql("select pg_terminate_backend(pid) from pg_stat_activity where usename = 'mike_auth'");
      expect((await own.get("/auth/session")).status).toBeGreaterThanOrEqual(500);
      expect(own.cookies).toEqual(before);
    } finally {
      await app.sql("alter role mike_auth connection limit -1");
    }
    expect(await own.signedIn()).toBe(true);
  });

  // --- What is refused ---------------------------------------------------------

  it("offers no provider that is not set up, and serves none of Better Auth's endpoints", async () => {
    await person("ann");
    expect((await browser().get("/auth/options")).body).toMatchObject({ google: false, setupRequired: false });
    expect(code(await browser().post("/auth/oauth", { provider: "google" }))).toEqual({ status: 403, code: "provider_disabled" });
    expect((await browser().post("/auth/setup", { email: address("first"), password: PASSWORD })).status).toBe(409);
    for (const route of ["/api/auth/sign-in/email", "/api/auth/sign-up/email", "/auth/sign-up/email", "/api/auth/get-session"]) {
      expect((await fetch(app.url + route, { method: "POST", headers: { Origin: "http://localhost:3000" } })).status, route).toBe(404);
    }
  });

  it("refuses everything that needs mail where there is none", async () => {
    const { own } = await person("abe");
    vi.stubEnv("SMTP_HOST", "");
    expect((await browser().get("/auth/options")).body).toMatchObject({ signup: false, emailLinks: false });
    for (const answer of [
      await browser().post("/auth/signup", { email: address("new") }), await browser().post("/auth/password-reset", { email: address("new") }),
      await askChange(own, address("new")), await reset("x".repeat(43)),
    ]) expect(answer.status).toBe(403);
  });

  // --- The database's logins -----------------------------------------------------

  it("gives each login of the backend its own job and no other", async () => {
    await expect(verifyAuth()).resolves.toBeUndefined();
    await expect(verifySignIn()).resolves.toBeUndefined();
    const run = async (setting: string, text: string) => {
      const client = new Client({ connectionString: process.env[setting] });
      await client.connect();
      try {
        await client.query("begin");
        await client.query(text);
        return "allowed";
      } catch (error) {
        return (error as { code: string }).code;
      } finally {
        await client.end();
      }
    };
    const denied = "42501";
    for (const text of ["select * from auth.users", "select * from auth.sessions", "select public.builtin_auth_delete_user(gen_random_uuid())"]) {
      expect(await run("MIKE_DATABASE_URL", text), text).toBe(denied);
    }
    for (const text of ["select * from public.projects", "select * from public.user_profiles", "delete from auth.users", "delete from auth.accounts",
      "truncate auth.sessions", "create table auth.mine ()", "select public.builtin_auth_delete_user(gen_random_uuid())"]) {
      expect(await run("MIKE_AUTH_DATABASE_URL", text), text).toBe(denied);
    }
    for (const text of ["select * from auth.users", "select * from auth.sessions", "select * from public.projects"]) {
      expect(await run("MIKE_ACCOUNTS_DATABASE_URL", text), text).toBe(denied);
    }
    expect(await run("MIKE_AUTH_DATABASE_URL", "select * from auth.sessions")).toBe("allowed");
  });

  it.each([
    ["MIKE_AUTH_DATABASE_URL", "mike_auth", "delete on auth.users", /DELETE on auth\.users/],
    ["MIKE_AUTH_DATABASE_URL", "mike_auth", "select on public.projects", /Mike's own tables/],
    ["MIKE_DATABASE_URL", "mike_app", "select on auth.sessions", /people's accounts directly/],
  ])("does not start when %s has more: %s, %s", async (setting, login, more, problem) => {
    const purpose = login === "mike_app"
      ? { variable: setting, login, data: true, signIn: [] }
      : { variable: setting, login, data: false, signIn: ["builtin_auth_release_address"], accountRows: true as const };
    const opened = openPostgresDb({ connectionString: process.env[setting]!, poolMax: 1 }, purpose);
    await app.sql(`grant ${more} to ${login}`);
    try {
      await expect(opened.verify()).rejects.toThrow(problem);
    } finally {
      await app.sql(`revoke ${more} from ${login}`);
      await opened.close();
    }
  });

  it("deletes an account only when it asked", async () => {
    const { id, email } = await person("bob");
    const admin = createAdminAuth();
    expect((await admin.deleteUser(id)).error).not.toBeNull();
    const { data: jobId, error } = await admin.deletionRequests!.record(id);
    expect(error).toBeNull();
    expect(await admin.deletionRequests!.verify({ userId: id, jobId: jobId as string })).toEqual({ email });
    expect(await admin.deletionRequests!.verify({ userId: id, jobId: randomUUID() })).toBeNull();
    expect((await admin.deleteUser(id)).error).toBeNull();
    expect((await browser().signIn(email, PASSWORD)).body.code).toBe("invalid_credentials");
  });

  it("lets the operator recover an account", async () => {
    const { email, own } = await person("cat");
    const { give } = await authenticator(own);
    await give(own);
    expect(await operator.resetMfa(owner, email)).toBeTruthy();
    expect(await own.signedIn()).toBe(false);
    const again = browser();
    expect((await again.signIn(email, PASSWORD)).status).toBe(200);
    expect((await again.get("/auth/mfa/assurance")).body.nextLevel).toBe("aal1");
    await operator.setPassword(owner, email, NEW_PASSWORD);
    expect(await again.signedIn()).toBe(false);
    expect((await browser().signIn(email, NEW_PASSWORD)).status).toBe(200);
    const next = address("cat-new");
    await expect(operator.setEmail(owner, email, next, false)).rejects.toMatchObject({ code: "55000" });
    expect(await operator.setEmail(owner, email, next, true)).toBeTruthy();
    expect((await browser().signIn(next, NEW_PASSWORD)).status).toBe(200);
    expect(await operator.signOut(owner, address("nobody"))).toBeNull();
    // However the operator types it, it is kept as people sign in with it.
    const capitals = `Cat.${address("Capitals")}`;
    expect(await operator.setEmail(owner, next.toUpperCase(), capitals, true)).toBeTruthy();
    expect(await operator.setConfirmed(owner, capitals.toUpperCase(), true)).toBeTruthy();
    expect((await browser().signIn(capitals, NEW_PASSWORD)).status).toBe(200);
  });
});
