import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { text } from "node:stream/consumers";
import { Client } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Browser, createAccount, startAuthApp, type AuthApp } from "../../../../__tests__/helpers/authApp";
import { fakeCompany, fakeGoogle, type AssertionChanges, type GooglePerson } from "../../../../__tests__/helpers/identityProviders";
import { startSmtpSink, type SmtpSink } from "../../../../__tests__/helpers/smtpSink";
import { totpCode, totpStep } from "../../../../__tests__/helpers/totp";
import { authDriver } from "../../driver";
import { finishSignInMail } from "../../session";
import * as operator from "../operator";

// Signing in at Google and at a company's login (SAML), the Word add-in's
// window, and the first account, asked of the application itself. The providers
// are helpers/identityProviders.ts; everything else is real.
const ready = authDriver() === "builtin" && process.env.SUPABASE_TEST_DB_URL;

const PASSWORD = "a long enough password";
const NEW_PASSWORD = "a different long password";
const WEB = "http://localhost:3000";
const WORD = "https://word.example.test";
const API = `${WEB}/api`;
const GOOGLE = { id: "a-client.apps.googleusercontent.com", secret: "a-client-secret", redirectUri: `${API}/auth/callback/google` };

(ready ? describe : describe.skip)("signing in elsewhere", () => {
  let app: AuthApp;
  let sink: SmtpSink;
  let owner: Client;
  let google: ReturnType<typeof fakeGoogle>;
  const domain = `${randomUUID().slice(0, 8)}.example`;
  const company = fakeCompany();
  const providerId = domain.replace(/\./g, "-");
  const address = (name: string, at = "example.test") => `${name}-${randomUUID().slice(0, 8)}@${at}`;

  beforeAll(async () => {
    sink = await startSmtpSink({ refuse: () => false });
    app = await startAuthApp({
      SMTP_HOST: "127.0.0.1", SMTP_PORT: String(sink.port), SMTP_TLS: "none", SMTP_FROM: "Mike <mike@example.test>",
      API_PUBLIC_URL: API, WORD_ADDIN_URL: WORD, AUTH_HANDOFF_ENCRYPTION_SECRET: "a-handoff-secret-0123456789-abcdefghij", // gitleaks:allow
      GOOGLE_SIGN_IN_OAUTH_CLIENT_ID: GOOGLE.id, GOOGLE_SIGN_IN_OAUTH_CLIENT_SECRET: GOOGLE.secret, SSO_ENABLED: "true",
    });
    google = fakeGoogle(GOOGLE);
    owner = new Client({ connectionString: process.env.SUPABASE_TEST_DB_URL });
    await owner.connect();
    await operator.putCompanyLogin(owner, { domains: [domain, `also.${domain}`], metadata: company.metadata, base: `${API}/auth` });
  }, 60_000);
  afterAll(async () => {
    google?.restore();
    if (owner) await operator.removeCompanyLogin(owner, providerId);
    await owner?.end();
    await app?.close();
    await sink?.close();
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await finishSignInMail();
  });

  const browser = () => new Browser(app.url);
  const onApi = (address: string) => address.replace(API, "");
  const failure = (location: string | null) => new URL(location!).searchParams.get("error_code");
  const codeIn = (location: string | null) => {
    const { searchParams } = new URL(location!);
    expect(searchParams.get("error_code")).toBeNull();
    return searchParams.get("code")!;
  };
  const exchange = (own: Browser, code: string) => own.post("/auth/exchange", { code });
  const user = async (own: Browser) => (await own.get("/auth/session")).body?.user;

  const startGoogle = async (own: Browser, body: object = {}, headers: Record<string, string> = {}) => {
    const { status, body: answer } = await own.request("POST", "/auth/oauth", { provider: "google", ...body }, headers);
    expect(status).toBe(200);
    return answer.url as string;
  };
  const backFromGoogle = async (own: Browser, person: GooglePerson) =>
    (await own.visit(`/auth/callback/google${google.consent(await startGoogle(own), person)}`)).location;
  const withGoogle = async (person: GooglePerson, own = browser()) => {
    const answer = await exchange(own, codeIn(await backFromGoogle(own, person)));
    expect(answer.status).toBe(200);
    return own;
  };
  const someone = (name: string): GooglePerson => ({ sub: randomUUID(), email: address(name), name: "Some One" });

  const startCompany = async (own: Browser, email: string) => {
    const { status, body } = await own.post("/auth/oauth", { provider: "sso", email });
    expect(status).toBe(200);
    return body.url as string;
  };
  const backFromCompany = async (own: Browser, email: string, changes?: AssertionChanges) => {
    const { acs, form } = company.logIn(await startCompany(own, email), email, changes);
    return (await own.visit(onApi(acs), form)).location;
  };
  const withCompany = async (email: string, own = browser()) => {
    const answer = await exchange(own, codeIn(await backFromCompany(own, email)));
    expect(answer.status).toBe(200);
    return own;
  };

  // --- Google ------------------------------------------------------------------

  describe("Google", () => {
    it("makes an account the first time and finds it the next, and keeps no key to theirs", async () => {
      const person = someone("ada");
      const own = await withGoogle(person);
      const first = await user(own);
      expect(first.email).toBe(person.email);
      expect(await user(await withGoogle(person))).toMatchObject({ id: first.id });
      const [row] = await app.sql(
        "select u.email_verified, u.image, a.access_token, a.refresh_token, a.id_token, p.email from auth.users u join auth.accounts a on a.user_id = u.id join public.user_profiles p on p.user_id = u.id where u.id = $1", [first.id]);
      expect(row).toEqual({ email_verified: true, image: null, access_token: null, refresh_token: null, id_token: null, email: person.email });
      // One session for each browser, and none left over from Google's side of it.
      expect(await app.sql("select 1 as one from auth.sessions where user_id = $1", [first.id])).toHaveLength(2);
    });

    it("signs in to the account an address already has, authenticator and all", async () => {
      const person = someone("bea");
      const id = await createAccount(person.email, PASSWORD);
      const own = await withGoogle(person);
      expect(await user(own)).toMatchObject({ id, currentPasswordRequired: true });
      const { id: factorId, totp } = (await own.post("/auth/mfa/enroll", { friendlyName: "Phone", currentPassword: PASSWORD })).body;
      expect((await own.post("/auth/mfa/challenge-and-verify", { factorId, code: totpCode(totp.secret, totpStep()) })).status).toBe(200);
      const again = await withGoogle(person);
      expect((await again.get("/auth/mfa/assurance")).body).toMatchObject({ currentLevel: "aal1", nextLevel: "aal2" });
      expect((await browser().signIn(person.email, PASSWORD)).status).toBe(200);
    });

    it("does not hand over an account whose address nobody has confirmed", async () => {
      const person = someone("cal");
      await createAccount(person.email, PASSWORD, false);
      expect(failure(await backFromGoogle(browser(), person))).toMatch(/^(account_not_confirmed|email_exists)$/);
      expect(await app.sql("select 1 from auth.accounts a join auth.users u on u.id = a.user_id where u.email = $1 and provider_id = 'google'", [person.email])).toHaveLength(0);
    });

    it("does not confirm an account again that the operator has suspended", async () => {
      const person = someone("cyd");
      const { id } = await user(await withGoogle(person));
      const confirmed = async () => (await app.sql("select email_verified from auth.users where id = $1", [id]))[0].email_verified;
      await owner.query("update auth.users set email_verified = false where id = $1", [id]);
      await owner.query("delete from auth.sessions where user_id = $1", [id]);
      expect(failure(await backFromGoogle(browser(), person))).toBe("account_not_confirmed");
      expect(await confirmed()).toBe(false);
      await owner.query("update auth.users set email_verified = true where id = $1", [id]);
      expect(await user(await withGoogle(person))).toMatchObject({ id });
    });

    it("takes over a sign-up nobody confirmed, whose link is then over", async () => {
      const person = someone("dot");
      await browser().post("/auth/signup", { email: person.email });
      const { token } = await sink.waitFor(person.email, "Confirm your email address");
      const own = await withGoogle(person);
      expect(await user(own)).toMatchObject({ email: person.email });
      expect((await browser().post("/auth/signup/confirm", { token, password: PASSWORD })).status).toBe(403);
      expect((await browser().signIn(person.email, PASSWORD)).status).toBe(400);
    });

    it("refuses an address Google has not verified, and someone who cancels", async () => {
      const person = { ...someone("eve"), email_verified: false };
      expect(failure(await backFromGoogle(browser(), person))).toBe("provider_email_needs_verification");
      expect(await app.sql("select 1 from auth.users where email = $1", [person.email])).toHaveLength(0);
      const own = browser();
      const { location } = await own.visit(`/auth/callback/google${google.cancel(await startGoogle(own))}`);
      expect(failure(location)).toBe("access_denied");
      expect(location).toMatch(new RegExp(`^${WEB}/auth/callback\\?`));
    });

    it("lets nobody new in when sign-up is closed", async () => {
      const [known, unknown] = [someone("abe"), someone("bob")];
      await withGoogle(known);
      vi.stubEnv("AUTH_SIGNUP_DISABLED", "true");
      expect((await browser().get("/auth/options")).body).toMatchObject({ google: true, signup: false });
      expect((await browser().post("/auth/signup", { email: address("new") })).status).toBe(403);
      expect(failure(await backFromGoogle(browser(), unknown))).toBe("signup_disabled");
      expect(await app.sql("select 1 from auth.users where email = $1", [unknown.email])).toHaveLength(0);
      await withGoogle(known);
      await withCompany(address("cat", domain));
    });

    it("finishes only in the browser that began, once, and in time", async () => {
      const [own, other] = [browser(), browser()];
      const code = codeIn(await backFromGoogle(own, someone("fay")));
      expect((await exchange(browser(), code)).body.code).toBe("bad_oauth_state");
      await startGoogle(other);
      expect((await exchange(other, code)).body.code).toBe("bad_oauth_state");
      expect(await other.signedIn()).toBe(false);
      const copy = own.copy();
      const statuses = await Promise.all([own, copy, own.copy()].map(async (one) => (await exchange(one, code)).status));
      expect(statuses.filter((status) => status === 200)).toHaveLength(1);

      const late = browser();
      const lateCode = codeIn(await backFromGoogle(late, someone("gil")));
      await app.sql("update auth.verifications set expires_at = now() - interval '1 second'");
      expect((await exchange(late, lateCode)).status).toBe(403);
      expect(await late.signedIn()).toBe(false);
    });

    it("can be begun in two tabs", async () => {
      const own = browser();
      const [one, two] = [await startGoogle(own), await startGoogle(own)];
      const person = someone("hal");
      for (const start of [one, two]) {
        const { location } = await own.visit(`/auth/callback/google${google.consent(start, person)}`);
        // The first one done clears the proof, and the browser is signed in.
        if (start === one) expect((await exchange(own, codeIn(location))).status).toBe(200);
      }
      expect(await own.signedIn()).toBe(true);
    });

    it("ignores a state it did not give out, a replayed one, and rubbish", async () => {
      const own = browser();
      const query = google.consent(await startGoogle(own), someone("ida"));
      codeIn((await own.visit(`/auth/callback/google${query}`)).location);
      for (const bad of [query, "?state=made-up&code=made-up", "?code=x", "", "?state=a&state=b", `?error=${"x".repeat(200)}`]) {
        const { status, location } = await own.visit(`/auth/callback/google${bad}`);
        expect(status, bad).toBe(303);
        expect(location, bad).toMatch(new RegExp(`^${WEB}/auth/callback\\?`));
        expect(failure(location), bad).toMatch(/^bad_oauth_(state|callback)$/);
      }
      expect(await own.signedIn()).toBe(false);
    });
  });

  // --- An account without a password ------------------------------------------------

  describe("an account without a password", () => {
    it("can get one soon after signing in, and only then", async () => {
      const person = someone("jan");
      const own = await withGoogle(person);
      expect((await user(own)).currentPasswordRequired).toBeUndefined();
      await app.sql("update auth.sessions set created_at = now() - interval '1 hour' where user_id = $1", [(await user(own)).id]);
      expect((await own.patch("/auth/password", { password: PASSWORD })).body.code).toBe("reauthentication_needed");
      const fresh = await withGoogle(person);
      expect((await fresh.patch("/auth/password", { password: PASSWORD })).status).toBe(200);
      expect((await browser().signIn(person.email, PASSWORD)).status).toBe(200);
      expect(await user(fresh)).toMatchObject({ currentPasswordRequired: true });
      expect((await fresh.post("/user/security/password-set")).body.passwordSet).toBe(true);
      expect((await fresh.patch("/auth/password", { password: NEW_PASSWORD })).body.code).toBe("current_password_required");
    });

    it("can have an authenticator, and a password by mail", async () => {
      const person = someone("kim");
      const own = await withGoogle(person);
      const { status, body } = await own.post("/auth/mfa/enroll", { friendlyName: "Phone" });
      expect(status).toBe(201);
      expect((await own.post("/auth/mfa/challenge-and-verify", { factorId: body.id, code: totpCode(body.totp.secret, totpStep()) })).status).toBe(200);
      await browser().post("/auth/password-reset", { email: person.email });
      const { token } = await sink.waitFor(person.email, "Reset your Mike password");
      expect((await browser().post("/auth/password-reset/confirm", { token, password: PASSWORD })).status).toBeLessThan(300);
      const after = browser();
      expect((await after.signIn(person.email, PASSWORD)).status).toBe(200);
      expect((await after.get("/auth/mfa/assurance")).body.nextLevel).toBe("aal2");
    });
  });

  // --- A company's login -------------------------------------------------------------

  describe("a company's login", () => {
    it("signs its people in, and makes their accounts", async () => {
      const email = address("lou", domain);
      const own = await withCompany(email);
      const { id } = await user(own);
      expect(await user(await withCompany(email))).toMatchObject({ id, email });
      const [row] = await app.sql("select email_verified, name from auth.users where id = $1", [id]);
      expect(row.email_verified).toBe(true);
      expect(row.name ?? "").not.toContain("@");
      await withCompany(address("mia", `also.${domain}`));
    });

    it("gives its administrator Mike's side", async () => {
      const response = await fetch(`${app.url}/auth/sso/saml2/sp/metadata?providerId=${providerId}`);
      expect(response.status).toBe(200);
      const xml = await response.text();
      expect(xml).toContain(`${API}/auth/sso/saml2/sp/acs/${providerId}`);
      expect(xml).toContain(company.request(await startCompany(browser(), address("a", domain))).audience.replaceAll("&", "&amp;"));
      expect((await fetch(`${app.url}/auth/sso/saml2/sp/metadata?providerId=nobody`)).status).toBe(404);
    });

    it("is used for exactly its own domains, where it is allowed", async () => {
      for (const other of [`sub.${domain}`, "elsewhere.example"]) {
        expect((await browser().post("/auth/oauth", { provider: "sso", email: address("a", other) })).body.code, other).toBe("sso_unavailable");
      }
      vi.stubEnv("SSO_ALLOWED_DOMAINS", "elsewhere.example");
      expect((await browser().post("/auth/oauth", { provider: "sso", email: address("a", domain) })).status).toBe(400);
      vi.stubEnv("SSO_ENABLED", "false");
      expect((await browser().post("/auth/oauth", { provider: "sso", email: address("a", domain) })).body.code).toBe("sso_disabled");
    });

    const someoneElse = `victim-${randomUUID().slice(0, 8)}@example.test`;
    const forge = (xml: string) => {
      const [assertion] = /<saml:Assertion[\s\S]*<\/saml:Assertion>/.exec(xml)!;
      const evil = assertion.replace(/ID="[^"]+"/, 'ID="_evil"').replace(/<(\w+:)?Signature[\s\S]*<\/(\w+:)?Signature>/, "").replace(/(<saml:NameID[^>]*>)[^<]+/, `$1boss@${domain}`);
      return { evil, assertion };
    };
    it.each<[string, AssertionChanges]>([
      ["an address outside its domains", { nameId: someoneElse }],
      ["an address at a subdomain", { nameId: `a@sub.${domain}` }],
      ["nobody's signature", { sign: "nothing" }],
      ["a signature on the envelope alone", { sign: "response" }],
      ["a signature with SHA-1", { sha1: true }],
      ["another audience", { audience: "https://another.example/metadata" }],
      ["another recipient", { recipient: `${API}/auth/sso/saml2/sp/acs/another` }],
      ["an answer that is over", { notOnOrAfter: new Date(Date.now() - 3_600_000) }],
      ["an answer to nothing that was asked", { inResponseTo: false }],
      ["an answer to another question", { inResponseTo: "_made-up" }],
      ["a changed name", { tamper: (xml) => xml.replace(/(<saml:NameID[^>]*>)[^<]+/, `$1boss@${domain}`) }],
      ["a comment inside the name", { nameId: `boss@${domain}<!---->.evil.test` }],
      ["a second assertion before the signed one", { tamper: (xml) => { const { evil, assertion } = forge(xml); return xml.replace(assertion, evil + assertion); } }],
      ["a second assertion after the signed one", { tamper: (xml) => { const { evil, assertion } = forge(xml); return xml.replace(assertion, assertion + evil); } }],
      ["the signed one hidden in an extension", { tamper: (xml) => { const { evil, assertion } = forge(xml); return xml.replace(assertion, `<samlp:Extensions>${assertion}</samlp:Extensions>${evil}`); } }],
      ["what is not XML", { tamper: () => "not xml" }],
      ["an entity in a DOCTYPE", { tamper: (xml) => `<!DOCTYPE r [<!ENTITY e SYSTEM "file:///etc/passwd">]>${xml}` }],
    ])("is not believed with %s", async (_what, changes) => {
      const own = browser();
      const location = await backFromCompany(own, address("ned", domain), changes);
      expect(failure(location)).toMatch(/^(sso_address_not_allowed|bad_oauth_callback|bad_oauth_state)$/);
      expect(new URL(location!).searchParams.get("code")).toBeNull();
      expect(await own.signedIn()).toBe(false);
      expect(await app.sql("select 1 from auth.users where email in ($1, $2)", [someoneElse, `boss@${domain}`])).toHaveLength(0);
    });

    it("signs in with a company that would rather have requests signed", async () => {
      const prefers = company.metadata.replace('WantAuthnRequestsSigned="false"', 'WantAuthnRequestsSigned="true"');
      expect(prefers).not.toBe(company.metadata);
      const mine = `${randomUUID().slice(0, 8)}.example`;
      await operator.putCompanyLogin(owner, { domains: [mine], metadata: prefers, base: `${API}/auth` });
      const email = address("kay", mine);
      expect(await user(await withCompany(email))).toMatchObject({ email });
    });

    it("is not believed twice, by another's key, or in another browser", async () => {
      const own = browser();
      const email = address("oda", domain);
      const { acs, form } = company.logIn(await startCompany(own, email), email);
      const code = codeIn((await own.visit(onApi(acs), form)).location);
      expect(failure((await own.visit(onApi(acs), form)).location)).toMatch(/^bad_oauth_/);
      expect((await exchange(browser(), code)).body.code).toBe("bad_oauth_state");

      const impostor = fakeCompany(company.entityId);
      const forged = impostor.logIn(await startCompany(own, email), email);
      expect(failure((await own.visit(onApi(forged.acs), forged.form)).location)).toMatch(/^bad_oauth_/);
    });

    it("does not take its people from one another when all log in at once", async () => {
      const emails = Array.from({ length: 6 }, (_, i) => address(`p${i}`, domain));
      const own = await Promise.all(emails.map((email) => withCompany(email)));
      expect(await Promise.all(own.map(async (one) => (await user(one)).email))).toEqual(emails);
    });

    it("answers rubbish at its address without a server error", async () => {
      const at = `/auth/sso/saml2/sp/acs/${providerId}`;
      const noise = Buffer.from("<a/>").toString("base64");
      for (const [path, form] of [[at, {}], [at, { SAMLResponse: "%%%" }], [at, { SAMLResponse: noise }], ["/auth/sso/saml2/sp/acs/nobody", { SAMLResponse: noise }],
        ["/auth/sso/saml2/sp/acs/..%2F..", { SAMLResponse: noise }]] as [string, Record<string, string>][]) {
        const { status, location } = await browser().visit(path, form);
        expect(status, path).toBe(303);
        expect(failure(location)).toMatch(/^bad_oauth_/);
      }
    });

    it("alone decides how its people sign in", async () => {
      const email = address("pam", domain);
      const own = await withCompany(email);
      expect((await own.patch("/auth/password", { password: PASSWORD })).body.code).toBe("user_sso_managed");
      expect((await own.patch("/auth/email", { email: address("x") })).body.code).toBe("user_sso_managed");
      await browser().post("/auth/password-reset", { email });
      const { token } = await sink.waitFor(email, "Log in to Mike with your company account");
      expect(token).toBeFalsy();
      expect(failure(await backFromGoogle(browser(), { ...someone("pam"), email }))).toBe("user_sso_managed");
    });

    it("opens no account that has moved to another address, whoever has the old one next", async () => {
      const email = address("lea", domain);
      const id = await createAccount(email, PASSWORD);
      expect(await user(await withCompany(email))).toMatchObject({ id });
      const moved = address("lea");
      await operator.setEmail(owner, email, moved, true);
      const next = await user(await withCompany(email));
      expect(next.id).not.toBe(id);
      expect((await browser().signIn(moved, PASSWORD)).body.user.id).toBe(id);
    });

    it("signs in at an allowed domain only, whoever asked", async () => {
      vi.stubEnv("SSO_ALLOWED_DOMAINS", domain);
      try {
        const answer = await backFromCompany(browser(), address("tom", domain), { nameId: address("tom", `also.${domain}`) });
        expect(failure(answer)).toBe("sso_address_not_allowed");
        await withCompany(address("tom", domain));
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("takes over a sign-up nobody confirmed, and leaves a held account alone", async () => {
      const [pending, held] = [address("quy", domain), address("ray", domain)];
      await browser().post("/auth/signup", { email: pending });
      await sink.waitFor(pending, "Confirm your email address");
      expect(await user(await withCompany(pending))).toMatchObject({ email: pending });
      await createAccount(held, PASSWORD, false);
      expect(failure(await backFromCompany(browser(), held))).toMatch(/^(account_not_confirmed|email_exists)$/);
    });

    it("is replaced by its first domain, shared with nobody, and gone when removed", async () => {
      const mine = `${randomUUID().slice(0, 8)}.example`;
      const put = (domains: string[], metadata = company.metadata) => operator.putCompanyLogin(owner, { domains, metadata, base: `${API}/auth` });
      const { id } = await put([mine]);
      await put([mine], fakeCompany().metadata);
      expect((await operator.listCompanyLogins(owner)).filter((login) => login.id === id)).toHaveLength(1);
      await expect(put([`x.${mine}`, mine])).rejects.toThrow(/already signs people in/);
      await expect(put(["y.example"], "<a/>")).rejects.toThrow(operator.MetadataProblem);
      expect(await operator.removeCompanyLogin(owner, id)).toBe(0);
      expect(await operator.removeCompanyLogin(owner, id)).toBeNull();
      expect((await browser().post("/auth/oauth", { provider: "sso", email: address("a", mine) })).body.code).toBe("sso_unavailable");
    });

    it("logs its people out when removed, and nobody else", async () => {
      const mine = `${randomUUID().slice(0, 8)}.example`;
      const { id } = await operator.putCompanyLogin(owner, { domains: [mine], metadata: company.metadata, base: `${API}/auth` });
      const theirs = await withCompany(address("ida", mine));
      const other = await withCompany(address("jon", domain));
      expect(await user(theirs)).toBeTruthy();
      expect(await operator.removeCompanyLogin(owner, id)).toBe(1);
      expect(await user(theirs)).toBeFalsy();
      expect(await user(other)).toBeTruthy();
    });
  });

  it("is set up, shown and taken away by the operator's commands, which refuse what is not metadata", async () => {
    const run = async (args: string[], input = "", env: Record<string, string> = {}) => {
      const child = spawn(process.execPath, ["--import", "tsx", "src/jobs/authAdmin.ts", ...args], {
        cwd: path.resolve(__dirname, "../../../../.."),
        env: { ...process.env, DATABASE_URL: process.env.SUPABASE_TEST_DB_URL, API_PUBLIC_URL: API, ...env },
      });
      child.stdin.on("error", () => {});
      child.stdin.end(input);
      const ended = new Promise<number | null>((resolve) => child.on("close", resolve));
      const [stdout, stderr] = await Promise.all([text(child.stdout), text(child.stderr)]);
      return { status: await ended, stdout, stderr };
    };
    const mine = `cli-${randomUUID().slice(0, 8)}.example`;
    const id = mine.replace(/\./g, "-");
    const added = await run(["sso-add", mine, "--metadata", "-"], fakeCompany().metadata);
    expect(added).toMatchObject({ status: 0, stderr: "" });
    expect(added.stdout).toContain(`${API}/auth/sso/saml2/sp/acs/${id}`);
    // Another company whose first domain makes the same name does not replace it.
    expect(await run(["sso-add", mine.replace("cli-", "cli."), "--metadata", "-"], fakeCompany().metadata)).toMatchObject({ status: 1, stdout: "" });
    expect((await run(["sso-add", mine, "--metadata", "-"], fakeCompany().metadata)).status).toBe(0);
    expect((await run(["sso-list"])).stdout).toContain(`${id}\t${mine}\n`);
    expect((await run(["sso-add", mine, "--metadata", "-"], "<html/>")).status).toBe(1);
    expect((await run(["sso-add", mine, "--metadata", "http://idp.example.test/metadata"])).stderr).toContain("must begin with https");
    expect((await run(["sso-add", `ada@${mine}`, "--metadata", "-"], fakeCompany().metadata)).stderr).toContain("is not a domain");
    expect((await run(["sso-add", mine, "--metadata", "-"], fakeCompany().metadata, { API_PUBLIC_URL: "" })).stderr).toContain("API_PUBLIC_URL is required");
    expect((await run(["sso-remove", id])).status).toBe(0);
    expect((await run(["sso-list"])).stdout).not.toContain(mine);
    expect(await run(["sso-remove", id])).toMatchObject({ status: 1, stderr: `There is no company login ${id}\n` });
  }, 60_000);

  // --- The Word add-in ----------------------------------------------------------------

  it("signs the Word add-in's task pane in from its window, once, and only from the add-in", async () => {
    const person = someone("sue");
    const word = { Origin: WORD };
    const [window, pane] = [browser(), browser()];
    const requestId = randomUUID();
    const start = await startGoogle(window, { callbackPath: "/oauth-dialog.html" }, word);
    const { location } = await window.visit(`/auth/callback/google${google.consent(start, person)}`);
    expect(location).toMatch(new RegExp(`^${WORD}/oauth-dialog\\.html\\?`));
    const { status, body } = await window.request("POST", "/auth/exchange", { code: codeIn(location), handoffRequestId: requestId }, word);
    expect(status).toBe(200);
    expect(Object.keys(body)).toEqual(["handoffTicket"]);

    const take = (own: Browser, id: string, headers: Record<string, string>) => own.request("POST", "/auth/handoff", { ticket: body.handoffTicket, requestId: id }, headers);
    expect((await take(browser(), requestId, {})).status).toBe(403);
    expect((await take(browser(), randomUUID(), word)).status).toBe(400);
    const taken = await take(pane, requestId, word);
    expect(taken.status).toBe(200);
    expect(taken.body.user.email).toBe(person.email);
    expect(taken.headers.getSetCookie().join()).toMatch(/SameSite=None/i);
    expect(await pane.signedIn()).toBe(true);
    expect((await take(browser(), requestId, word)).status).toBe(400);

    const cancelled = await browser();
    const refused = await cancelled.visit(`/auth/callback/google${google.cancel(await startGoogle(cancelled, { callbackPath: "/oauth-dialog.html" }, word))}`);
    expect(new URL(refused.location!).searchParams.get("error_description")).toBe("Sign-in was cancelled.");
  });

  // --- The first account ----------------------------------------------------------------

  it("lets the first account be made only while there is none", async () => {
    // Inside a transaction that is undone: other suites have accounts here.
    await owner.query("begin");
    try {
      await owner.query("set local session_replication_role = replica");
      await owner.query("delete from auth.users");
      await owner.query("set local session_replication_role = origin");
      const make = async (email: string) => (await owner.query("select public.builtin_auth_create_first_account($1, 'scrypt-hash') as id", [email])).rows[0].id;
      expect((await owner.query("select public.builtin_auth_first_account() as id")).rows[0].id).toBeNull();
      const id = await make("First@Example.test");
      expect(id).toBeTruthy();
      expect(await make("second@example.test")).toBeNull();
      expect((await owner.query("select email, email_verified from auth.users")).rows).toEqual([{ email: "first@example.test", email_verified: true }]);
      expect((await owner.query("select public.builtin_auth_first_account() as id")).rows[0].id).toBe(id);
    } finally {
      await owner.query("rollback");
    }
  });
});
