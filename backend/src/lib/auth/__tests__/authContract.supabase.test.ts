import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  accessTokenOf, ageRefreshTokens, Browser, createAccount, expireAccessToken, startAuthApp, type AuthApp,
} from "../../../__tests__/helpers/authApp";
import { stackAccounts } from "../../../__tests__/helpers/stack";
import { totpCode, totpStep } from "../../../__tests__/helpers/totp";
import { authDriver } from "../driver";

// How signing in behaves, asked of the running API through its own routes, and
// so of whichever driver AUTH_DRIVER names. One suite for both: what it checks
// is what an account on either may rely on. scripts/test-pg-direct-stack.sh
// runs it on GoTrue and on the built-in driver; what only the latter promises
// is in builtin/__tests__/builtinAuth.pgdirect.test.ts.
const ready = process.env.SUPABASE_TEST_URL && process.env.SUPABASE_TEST_DB_URL;

// GoTrue has a short-lived token and another to refresh it with; the built-in
// driver has one that is good while the database has its session.
const refreshes = authDriver() === "supabase";

const PASSWORD = "a long enough password";
const NEW_PASSWORD = "a different long password";
const address = (name: string) => `${name}-${randomUUID().slice(0, 8)}@example.test`;

(ready ? describe : describe.skip)("signing in, on either driver", () => {
  let app: AuthApp;
  beforeAll(async () => {
    app = await startAuthApp();
  }, 60_000);
  afterAll(() => app?.close());

  const browser = () => new Browser(app.url);
  async function person(name: string) {
    const email = address(name);
    const id = await createAccount(email, PASSWORD);
    const own = browser();
    const answer = await own.signIn(email, PASSWORD);
    expect(answer.status).toBe(200);
    return { id, email, own, answer };
  }

  it("signs in with the right password, in a cookie no script can read", async () => {
    const { id, email, own, answer } = await person("ada");
    expect(answer.body).toEqual({
      user: expect.objectContaining({ id, email, pendingEmail: null, createdWithGoogle: false, passwordPending: false }),
    });
    expect(answer.headers.get("cache-control")).toContain("no-store");
    const cookies = answer.headers.getSetCookie();
    expect(cookies.length).toBeGreaterThan(0);
    for (const cookie of cookies) {
      expect(cookie).toMatch(/^mike-session(\.\d+|-\d+)?=/);
      expect(cookie).toMatch(/; HttpOnly/i);
      expect(cookie).toMatch(/; SameSite=Lax/i);
      expect(cookie).toMatch(/; Path=\//i);
      expect(cookie).toMatch(/; Max-Age=34560000/i);
      // Added in production, where the site is https (lib/authSession.test.ts).
      expect(cookie).not.toMatch(/; Secure/i);
    }
    expect((await own.get("/auth/session")).body.user).toEqual(answer.body.user);
  });

  it("does not mind how the address is written", async () => {
    const { email } = await person("Bea");
    expect((await browser().signIn(`  ${email.toUpperCase()} `, PASSWORD)).status).toBe(200);
  });

  it("answers a wrong password and an unknown account alike", async () => {
    const { email } = await person("cal");
    const wrong = await browser().signIn(email, "not the password");
    const nobody = await browser().signIn(address("nobody"), "not the password");
    expect(wrong.status).toBe(400);
    expect(wrong.body.code).toBe("invalid_credentials");
    expect({ status: nobody.status, body: nobody.body }).toEqual({ status: wrong.status, body: wrong.body });
    expect(wrong.headers.getSetCookie()).toEqual([]);
  });

  it("takes the access token as a bearer token, and nothing made up", async () => {
    const { own, id } = await person("dot");
    const token = accessTokenOf(own);
    const as = (value: string) => browser().request("GET", "/user/profile", undefined, { Authorization: `Bearer ${value}` });
    expect((await as(token)).status).toBe(200);
    for (const bad of ["nonsense", `${token.slice(0, -4)}AAAA`, "A".repeat(32), "%00"]) expect((await as(bad)).status, bad).toBe(401);
    if (!refreshes) return;
    const [head, body, signature] = token.split(".");
    const claims = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    const forge = (header: object, payload: object) =>
      [header, payload].map((part) => Buffer.from(JSON.stringify(part)).toString("base64url")).join(".");
    for (const bad of [
      "nonsense",
      `${head}.${body}.${signature.slice(0, -4)}AAAA`,
      `${head}.${Buffer.from(JSON.stringify({ ...claims, sub: randomUUID() })).toString("base64url")}.${signature}`,
      `${forge({ alg: "none", typ: "JWT" }, claims)}.`,
      `${forge({ alg: "none", typ: "JWT" }, claims)}.${signature}`,
    ]) {
      expect((await as(bad)).status, bad.slice(0, 20)).toBe(401);
    }
    expect(claims.sub).toBe(id);
  });

  it("refuses a request without a session", async () => {
    expect((await browser().get("/auth/session")).status).toBe(401);
    expect((await browser().get("/user/profile")).status).toBe(401);
  });

  if (refreshes) it("refreshes a session whose access token is over, once for a burst of requests", async () => {
    const { own } = await person("eve");
    expireAccessToken(own);
    const before = new Map(own.cookies);
    const tabs = Array.from({ length: 6 }, () => own.copy());
    const answers = await Promise.all(tabs.map((tab) => tab.get("/auth/session")));
    expect(answers.map((answer) => answer.status)).toEqual([200, 200, 200, 200, 200, 200]);
    for (const tab of tabs) {
      expect(tab.cookies).not.toEqual(before);
      expect(await tab.signedIn()).toBe(true);
    }
  });

  if (refreshes) it("ends a session whose old refresh token comes back", async () => {
    const { id, own } = await person("fay");
    const thief = own.copy();
    for (let i = 0; i < 2; i += 1) {
      expireAccessToken(own);
      expect(await own.signedIn()).toBe(true);
    }
    await ageRefreshTokens(app, id);
    expireAccessToken(thief);
    const refused = await thief.get("/auth/session");
    expect(refused.status).toBe(401);
    expect(refused.body.code).toBe("session_expired");
    expect(thief.hasSession()).toBe(false);
    // For the owner too, from the next refresh at the latest: nobody can tell
    // which of the two is the thief.
    expireAccessToken(own);
    expect(await own.signedIn()).toBe(false);
  });

  it("signs out one session, or all of them, at once", async () => {
    const { email, own } = await person("gil");
    const laptop = browser();
    const phone = browser();
    await laptop.signIn(email, PASSWORD);
    await phone.signIn(email, PASSWORD);
    const kept = own.copy();
    expect((await own.post("/auth/logout")).status).toBe(204);
    expect(own.hasSession()).toBe(false);
    expect(await kept.signedIn()).toBe(false);
    expect(await laptop.signedIn()).toBe(true);

    const token = accessTokenOf(phone);
    expect((await laptop.post("/auth/logout", { scope: "global" })).status).toBe(204);
    expect(await phone.signedIn()).toBe(false);
    expect((await browser().request("GET", "/user/profile", undefined, { Authorization: `Bearer ${token}` })).status).toBe(401);
    // Signing out without a session is not an error.
    expect((await browser().post("/auth/logout")).status).toBe(204);
  });

  // One tab logs out while the other is being answered, so it still sends the
  // cookie from before. By then the browser has a newer one, and somebody who
  // was told that they are logged out has to be.
  it.each([
    ["a new password", async (own: Browser) => own.patch("/auth/password", { password: NEW_PASSWORD, currentPassword: PASSWORD })],
    ["an authenticator's code", async (own: Browser) => {
      const { id, totp } = (await own.post("/auth/mfa/enroll", { friendlyName: "Phone", currentPassword: PASSWORD })).body;
      return own.post("/auth/mfa/challenge-and-verify", { factorId: id, code: totpCode(totp.secret, totpStep()) });
    }],
  ])("signs out a browser whose other tab has just given %s", async (what, change) => {
    const { email, own } = await person("gus");
    const tab = own.copy();
    expect((await change(own)).status).toBe(200);
    const phone = browser();
    await phone.signIn(email, what === "a new password" ? NEW_PASSWORD : PASSWORD);
    expect((await tab.post("/auth/logout")).status).toBe(204);
    expect(await own.signedIn()).toBe(false);
    expect(await phone.signedIn()).toBe(true);
  });

  it("changes a password, which ends the account's other sessions", async () => {
    const { email, own } = await person("hal");
    const other = browser();
    await other.signIn(email, PASSWORD);
    expect((await own.patch("/auth/password", { password: "short" })).body.code).toBe("password_too_short");
    // GoTrue has no use for the current password. The built-in driver has, and
    // is asked about in builtin/__tests__.
    expect((await own.patch("/auth/password", { password: PASSWORD, currentPassword: PASSWORD })).body.code).toBe("same_password");
    expect(await other.signedIn()).toBe(true);

    const changed = await own.patch("/auth/password", { password: NEW_PASSWORD, currentPassword: PASSWORD });
    expect(changed.status).toBe(200);
    expect(changed.body.user).toMatchObject({ email, passwordPending: false });
    expect(await own.signedIn()).toBe(true);
    expect(await other.signedIn()).toBe(false);
    expect((await browser().signIn(email, PASSWORD)).status).toBe(400);
    expect((await browser().signIn(email, NEW_PASSWORD)).status).toBe(200);

    const everywhere = await own.patch("/auth/password", { password: PASSWORD, currentPassword: NEW_PASSWORD, signOut: true });
    expect(everywhere.body.sessionsRevoked).toBe(true);
    expect(await own.signedIn()).toBe(false);
  });

  it("adds an authenticator and asks for it", async () => {
    const { email, own } = await person("ida");
    const other = browser();
    await other.signIn(email, PASSWORD);
    const assurance = async (who: Browser) => {
      const { currentLevel, nextLevel } = (await who.get("/auth/mfa/assurance")).body;
      return [currentLevel, nextLevel];
    };
    expect(await assurance(own)).toEqual(["aal1", "aal1"]);

    const enrolled = await own.post("/auth/mfa/enroll", { friendlyName: "Phone", currentPassword: PASSWORD });
    expect(enrolled.status).toBe(201);
    const { id: factorId, totp } = enrolled.body;
    expect(enrolled.body).toMatchObject({ type: "totp", friendly_name: "Phone" });
    expect(totp.qr_code).toMatch(/^data:image\/svg\+xml;utf-8,/);
    expect(totp.uri).toMatch(/^otpauth:\/\/totp\//);
    expect(new URL(totp.uri).searchParams.get("secret")).toBe(totp.secret);
    const wrong = "000000";
    // The next step's code is accepted too, so a second one need not wait.
    const code = (ahead = 0) => totpCode(totp.secret, totpStep() + ahead);

    // Not in force until a code proves the app has the secret.
    const pending = (await own.get("/auth/mfa/factors")).body;
    expect(pending.all).toMatchObject([{ id: factorId, factor_type: "totp", status: "unverified", friendly_name: "Phone" }]);
    expect(pending.totp).toEqual([]);
    expect(await assurance(own)).toEqual(["aal1", "aal1"]);

    const challenge = await own.post("/auth/mfa/challenge", { factorId });
    expect(challenge.body).toMatchObject({ id: expect.any(String), expires_at: expect.any(Number) });
    const attempt = { factorId, challengeId: challenge.body.id };
    const refused = await own.post("/auth/mfa/verify", { ...attempt, code: wrong });
    expect(refused.status).toBe(422);
    expect(refused.body.code).toBe("mfa_verification_failed");
    expect((await own.post("/auth/mfa/verify", { ...attempt, code: code() })).status).toBe(200);
    expect(await assurance(own)).toEqual(["aal2", "aal2"]);
    expect((await own.get("/auth/mfa/factors")).body.totp).toMatchObject([{ id: factorId, status: "verified" }]);
    // Signed in with the password alone, so it is over.
    expect(await other.signedIn()).toBe(false);

    // The password alone now opens a session that can change nothing.
    const next = browser();
    await next.signIn(email, PASSWORD);
    expect(await assurance(next)).toEqual(["aal1", "aal2"]);
    for (const answer of [
      await next.patch("/auth/password", { password: NEW_PASSWORD, currentPassword: PASSWORD }),
      await next.post("/auth/mfa/enroll", { friendlyName: "Mine now", currentPassword: PASSWORD }),
      await next.delete(`/auth/mfa/factors/${factorId}`),
    ]) {
      expect(answer.body.code).toBe("insufficient_aal");
    }
    const stale = next.copy();
    expect((await next.post("/auth/mfa/challenge-and-verify", { factorId, code: code(1) })).status).toBe(200);
    expect(await assurance(next)).toEqual(["aal2", "aal2"]);
    // The level is the session's, so it survives a refresh; a token issued
    // before the code was given does not gain it.
    if (refreshes) expireAccessToken(next);
    expect(await assurance(next)).toEqual(["aal2", "aal2"]);
    expect((await stale.get("/auth/mfa/assurance")).body.currentLevel).not.toBe("aal2");

    expect((await next.delete(`/auth/mfa/factors/${factorId}`)).status).toBe(200);
    const after = browser();
    await after.signIn(email, PASSWORD);
    expect(await assurance(after)).toEqual(["aal1", "aal1"]);
  });

  // Not a promise, but how it is with GoTrue, and so with both: the second
  // factor holds for as long as the account has one.
  it("takes an authenticator away without asking again, and lets in who was waiting to give its code", async () => {
    const { id, email, own } = await person("ivy");
    const { id: factorId, totp } = (await own.post("/auth/mfa/enroll", { friendlyName: "Phone", currentPassword: PASSWORD })).body;
    await own.post("/auth/mfa/challenge-and-verify", { factorId, code: totpCode(totp.secret, totpStep()) });
    await app.sql("update public.user_profiles set mfa_on_login = true where user_id = $1", [id]);
    const waiting = browser();
    await waiting.signIn(email, PASSWORD);
    expect((await waiting.get("/projects")).body.code).toBe("mfa_verification_required");
    expect((await own.delete(`/auth/mfa/factors/${factorId}`)).status).toBe(200);
    expect((await waiting.get("/projects")).status).toBe(200);
  });

  it("keeps one account's authenticators from another", async () => {
    const [jo, kim] = [await person("jo"), await person("kim")];
    const { id: factorId } = (await jo.own.post("/auth/mfa/enroll", { friendlyName: "Phone", currentPassword: PASSWORD })).body;
    for (const answer of [
      await kim.own.post("/auth/mfa/challenge", { factorId }),
      await kim.own.delete(`/auth/mfa/factors/${factorId}`),
    ]) {
      expect(answer.status).toBe(404);
      expect(answer.body.code).toBe("mfa_factor_not_found");
    }
    expect((await jo.own.get("/auth/mfa/factors")).body.all).toHaveLength(1);
  });

  it("ends every session of a deleted account at once", async () => {
    const { id, email, own } = await person("lou");
    const token = accessTokenOf(own);
    expect((await stackAccounts().deleteUser(id)).error).toBeNull();
    expect((await browser().request("GET", "/user/profile", undefined, { Authorization: `Bearer ${token}` })).status).toBe(401);
    expect(await own.signedIn()).toBe(false);
    expect((await browser().signIn(email, PASSWORD)).body.code).toBe("invalid_credentials");
    expect((await stackAccounts().deleteUser(id)).error?.message).toMatch(/not\s*found/i);
  });

  it("changes nothing for a request from another site", async () => {
    const { own } = await person("max");
    const elsewhere = { Origin: "https://elsewhere.example" };
    expect((await own.request("PATCH", "/auth/password", { password: NEW_PASSWORD }, elsewhere)).status).toBe(403);
    expect((await own.request("POST", "/auth/logout", {}, elsewhere)).status).toBe(403);
    expect(await own.signedIn()).toBe(true);
  });
});
