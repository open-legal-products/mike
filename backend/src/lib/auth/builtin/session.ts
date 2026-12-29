import { randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import { clearProofCookie, nextLogin, readProofCookie, readSessionCookie, writeProofCookie, writeSessionCookie } from "../../authSession";
import { authSessionMaxMs, signUpClosed } from "../../runtimeConfig";
import { sendsAuthMail } from "../driver";
import type { AssuranceAnswer, RequestAuth, SessionAuth, SessionClient, SessionUser } from "../types";
import { ask, sealedToken } from "./betterAuth";
import { answer, BuiltinAuthError, refused, secondFactorRequired, sessionOver, type Answer } from "./errors";
import { changeAddress, mailAddressChanged, mailReset, mailSignUp, passwordLinkFor, requestEmailChange, useEmailLink } from "./links";
import { accountForCode, newProof, PROVIDER_SECONDS, startAt, type Provider } from "./providers";
import { qrDataUri } from "./qr";
import { onlyCompanyLogin, type BuiltinUser } from "./users";

/**
 * One request's session with the built-in sign-in: what modules/auth asks for,
 * done by Better Auth (./betterAuth.ts). What is decided here is what Mike asks
 * for beyond it: when a second factor is needed, and that a code works once.
 */
type AssuranceLevel = "aal1" | "aal2";
/** A live session, whose token the request has shown it holds. */
type Live = { token: string; aal: AssuranceLevel; since: Date; user: BuiltinUser };
/** One that came in a cookie, and the login that is from. */
type Held = Live & { login: number };

/** What Better Auth issues. Anything else is not worth asking the database about. */
const TOKEN = /^[A-Za-z0-9]{32}$/;
const headersOf = (token: string) => new Headers({ authorization: `Bearer ${token}` });
/** GoTrue's: how long a challenge may be answered. */
const CHALLENGE_SECONDS = 5 * 60;
/** Longer than Better Auth takes a code for, which is 90 seconds. */
const USED_CODE_MINUTES = 10;
/** How lately somebody without a password has to have signed in to change how the account signs in. */
const FRESH_MINUTES = 15;

type Row = { id: string; email: string; emailVerified: boolean; pendingEmail?: string | null };
async function userOf(row: Row): Promise<BuiltinUser> {
  const [factor, ways] = await ask(({ kysely }) => Promise.all([
    kysely.selectFrom("two_factors").select(["id", "verified", "friendly_name"]).where("user_id", "=", row.id).executeTakeFirst(),
    kysely.selectFrom("accounts").select("provider_id").where("user_id", "=", row.id).orderBy("created_at").orderBy("id").execute(),
  ]));
  const providers = ways.map(({ provider_id }) => provider_id);
  return {
    id: row.id,
    email: row.email,
    // Only whether there is one is asked of it.
    email_confirmed_at: row.emailVerified ? new Date(0).toISOString() : null,
    new_email: row.pendingEmail ?? null,
    user_metadata: {},
    app_metadata: { provider: providers[0] && providers[0] !== "credential" ? providers[0] : "email" },
    password_set: providers.includes("credential"),
    // Its company says who signs in to it, and nothing else does.
    sso_only: onlyCompanyLogin(providers),
    factors: factor
      ? [{ id: factor.id, friendly_name: factor.friendly_name, factor_type: "totp", status: factor.verified ? "verified" : "unverified" }]
      : [],
  };
}

async function sessionOf(token: string): Promise<Live> {
  const found = TOKEN.test(token) ? await ask(({ auth }) => auth.api.getSession({ headers: headersOf(token) })) : null;
  if (!found) throw sessionOver();
  // Better Auth ends a session nobody uses. One in use it would keep for good,
  // and with it a copy of its token. A new password or an authenticator's code
  // begins a new session, so whoever can give those is not sent away by this.
  if (Date.now() - new Date(found.session.createdAt).getTime() > authSessionMaxMs()) {
    await ask(({ internalAdapter }) => internalAdapter.deleteSession(token));
    throw sessionOver();
  }
  return { token, aal: found.session.aal === "aal2" ? "aal2" : "aal1", since: found.session.createdAt, user: await userOf(found.user) };
}
const accountOf = async (userId: string) => {
  const row = await ask(({ internalAdapter }) => internalAdapter.findUserById(userId));
  if (!row) throw sessionOver();
  return userOf(row as Row);
};

const secondFactor = (user: BuiltinUser) => user.factors.find((factor) => factor.status === "verified");
const levels = ({ user, aal }: Live) => ({ currentLevel: aal, nextLevel: secondFactor(user) ? "aal2" : aal });

/** End this session, or every one of the account: that takes its second factor, where it has one. */
async function endSessions(live: Live, everywhere: boolean): Promise<void> {
  if (everywhere && live.aal !== "aal2" && secondFactor(live.user)) throw secondFactorRequired();
  await ask(({ internalAdapter }) => everywhere ? internalAdapter.deleteUserSessions(live.user.id) : internalAdapter.deleteSession(live.token));
}

class BuiltinSession implements SessionClient {
  private held: Promise<Held | null> | null = null;

  constructor(private readonly req: Request, private readonly res: Response) {}

  /** This request's session, read from its cookie once; null without one. */
  current(): Promise<Held | null> {
    return (this.held ??= this.load());
  }

  private async load(): Promise<Held | null> {
    const cookie = readSessionCookie(this.req);
    return cookie && { ...(await sessionOf(cookie.value)), login: cookie.login };
  }

  private async required(): Promise<Held> {
    const held = await this.current();
    if (!held) throw refused(401, "no_authorization", "There is no session");
    return held;
  }

  /** Carry on as `live`, in a cookie that counts before the ones there were. */
  private hold(live: Live): Held {
    const held = { ...live, login: nextLogin(this.req) };
    writeSessionCookie(this.req, this.res, held.login, held.token);
    this.held = Promise.resolve(held);
    return held;
  }

  /** A new session of the same account, in place of the one this request came with. */
  private async replace({ user: { id }, token: previous }: Live, aal: AssuranceLevel): Promise<Held> {
    return this.begin(id, aal, previous);
  }

  /** Begin a session of this account, for somebody who has just shown that it is theirs. */
  private async begin(userId: string, aal: AssuranceLevel = "aal1", previous?: string): Promise<Held> {
    const { token, createdAt } = await ask(({ internalAdapter }) =>
      internalAdapter.createSession(userId, false, { aal, ...(previous && { previousToken: sealedToken(previous) }) }, true));
    return this.hold({ token, aal, since: createdAt, user: await accountOf(userId) });
  }

  private async signIn({ email, password }: { email: string; password: string }) {
    const before = await ask(({ kysely }) => kysely.selectFrom("accounts").innerJoin("users", "users.id", "accounts.user_id")
      .select("accounts.password").where("users.email", "=", email.toLowerCase()).where("provider_id", "=", "credential").executeTakeFirst());
    const { token, user } = await ask(({ auth }) => auth.api.signInEmail({ body: { email, password } }));
    // Checking a password takes a while. If it was changed meanwhile, that ended
    // the sessions there were, and this one came after. The lock waits for a change under way.
    const now = await ask(({ kysely }) => kysely.selectFrom("accounts").select("password")
      .where("user_id", "=", user.id).where("provider_id", "=", "credential").forShare().executeTakeFirst());
    if (before?.password !== now?.password) {
      await ask(({ internalAdapter }) => internalAdapter.deleteSession(token));
      throw refused(400, "invalid_credentials", "The password was changed while signing in");
    }
    // The browser leaves the session it had, if any.
    await this.endSession(false);
    const held = this.hold({ token, aal: "aal1", since: new Date(), user: await accountOf(user.id) });
    await ask(({ kysely }) => kysely.deleteFrom("sessions").where("expires_at", "<", new Date()).execute());
    return signedIn(held);
  }

  /** Send the browser to a provider. It keeps the proof it has, so that two tabs can both finish. */
  private async signInAt(provider: Provider, redirectTo: string) {
    const proof = readProofCookie(this.req) ?? newProof();
    const url = await startAt(provider, redirectTo, proof);
    writeProofCookie(this.req, this.res, proof, PROVIDER_SECONDS);
    return { url };
  }

  /** The browser is back from one, with the code it was given (./providers.ts). */
  private async finishSignIn(code: string) {
    const userId = await accountForCode(code, readProofCookie(this.req));
    await this.endSession(false);
    const held = await this.begin(userId);
    clearProofCookie(this.req, this.res);
    return signedIn(held);
  }

  /** Take on a session begun by another page of the same person: the Word add-in's sign-in window, for its task pane. */
  private async adopt(token: string) {
    const live = await sessionOf(token);
    if (readSessionCookie(this.req)?.value !== token) await this.endSession(false);
    return signedIn(this.hold(live));
  }

  /**
   * Before the account gets a new password, address or authenticator, which
   * would be another way in: the session has used the authenticator there is, if
   * any, and whoever is there knows the password. A session can be a copy, and
   * its holder could otherwise keep the account and shut its owner out. An
   * account without a password signs in elsewhere, and has to have done so lately.
   */
  private async proveOwner(currentPassword: string | undefined): Promise<Held> {
    const held = await this.required();
    if (held.aal !== "aal2" && secondFactor(held.user)) throw secondFactorRequired();
    if (!held.user.password_set) {
      if (Date.now() - held.since.getTime() > FRESH_MINUTES * 60_000) throw refused(403, "reauthentication_needed", "This needs a new sign-in");
      return held;
    }
    if (!currentPassword) throw refused(400, "current_password_required", "This needs the account's current password");
    try {
      await ask(({ auth }) => auth.api.verifyPassword({ body: { password: currentPassword }, headers: headersOf(held.token) }));
    } catch (error) {
      if (error instanceof BuiltinAuthError && error.code === "invalid_credentials") {
        throw refused(400, "current_password_incorrect", "The current password is not correct");
      }
      throw error;
    }
    return held;
  }

  /** Every session ends with it, and every link that was mailed (builtin_password_changed, in builtin-auth.sql). This one goes on as another. */
  private async changePassword(password: string, currentPassword: string | undefined) {
    const held = await this.proveOwner(currentPassword);
    if (held.user.sso_only) throw managedByCompany();
    const headers = headersOf(held.token);
    if (!held.user.password_set) await ask(({ auth }) => auth.api.setPassword({ body: { newPassword: password }, headers }));
    else {
      if (password === currentPassword) throw refused(422, "same_password", "The new password is the current one");
      await ask(({ auth }) => auth.api.changePassword({
        body: { newPassword: password, currentPassword: currentPassword!, revokeOtherSessions: false }, headers,
      }));
    }
    return { user: (await this.replace(held, held.aal)).user };
  }

  /** The answer is the same for any address: this has not looked whether it has an account. */
  private async signUp(email: string) {
    if (!sendsAuthMail() || signUpClosed()) throw refused(403, "signup_disabled", "Sign-up is not available");
    mailSignUp(email);
    // The id is nobody's, as GoTrue's is when the address has an account.
    return { user: { id: randomUUID(), email: email.toLowerCase(), user_metadata: { password_pending: true } }, session: null };
  }

  /**
   * The link proves the mailbox, and whoever opened it chooses the password.
   * Nobody is signed in by it, here or anywhere. An account with an
   * authenticator is asked for a code at the next login as before.
   */
  private async resetPassword({ token, password }: { token: string; password: string }): Promise<string> {
    requireMail();
    const userId = await ask(() => passwordLinkFor(token));
    if (!userId) throw linkSpent();
    await ask(({ auth }) => auth.api.resetPassword({ body: { token, newPassword: password } }));
    return userId;
  }
  private async completeSignUp({ token, password }: { token: string; password: string }) {
    const { email } = await accountOf(await this.resetPassword({ token, password }));
    return this.signIn({ email, password });
  }

  private async changeEmail(email: string, currentPassword: string | undefined) {
    requireMail();
    const { user } = await this.proveOwner(currentPassword);
    if (user.sso_only) throw managedByCompany();
    if (email === user.email) return { user };
    await ask(() => requestEmailChange({ id: user.id, email: user.email, confirmed: Boolean(user.email_confirmed_at) }, email));
    return { user: await accountOf(user.id) };
  }
  private async confirmEmailChange(token: string) {
    requireMail();
    const held = await this.required();
    if (held.aal !== "aal2" && secondFactor(held.user)) throw secondFactorRequired();
    const email = await ask(() => useEmailLink(token, held.user.id));
    if (!email) throw linkSpent();
    await ask(() => changeAddress(held.user.id, email));
    if (held.user.email_confirmed_at) mailAddressChanged(held.user.email, email);
    return { user: await accountOf(held.user.id) };
  }

  private async enroll(friendlyName: string, currentPassword: string | undefined) {
    const { user, token } = await this.proveOwner(currentPassword);
    // Better Auth keeps one for each account.
    if (secondFactor(user)) throw refused(422, "too_many_enrolled_mfa_factors", "The account has an authenticator");
    const enabled = await ask(({ auth }) => auth.api.enableTwoFactor({ body: { password: currentPassword }, headers: headersOf(token) }));
    if (!("totpURI" in enabled)) throw new Error("Better Auth did not return the authenticator's link");
    const { id } = await ask(({ kysely }) =>
      kysely.updateTable("two_factors").set({ friendly_name: friendlyName }).where("user_id", "=", user.id).returning("id").executeTakeFirstOrThrow());
    const uri = enabled.totpURI;
    return { id, type: "totp", friendly_name: friendlyName, totp: { qr_code: qrDataUri(uri), secret: new URL(uri).searchParams.get("secret")!, uri } };
  }

  private async factor(factorId: string) {
    const held = await this.required();
    if (!held.user.factors.some((factor) => factor.id === factorId)) throw refused(404, "mfa_factor_not_found", "No such authenticator");
    return held;
  }

  /** Nothing is kept of it: a code depends on the time alone, and is taken once whatever it answers. */
  private async challenge(factorId: string) {
    await this.factor(factorId);
    return { id: randomUUID(), type: "totp", expires_at: Math.floor(Date.now() / 1000) + CHALLENGE_SECONDS };
  }

  private async verify({ factorId, code }: { factorId: string; code: string }) {
    const held = await this.factor(factorId);
    await ask(({ auth }) => auth.api.verifyTOTP({ body: { code }, headers: headersOf(held.token) }));
    const fresh = await ask(async ({ kysely }) => {
      await kysely.deleteFrom("used_totp_codes").where("used_at", "<", new Date(Date.now() - USED_CODE_MINUTES * 60_000)).execute();
      return kysely.insertInto("used_totp_codes").values({ two_factor_id: factorId, code }).onConflict((row) => row.doNothing())
        .returning("code").executeTakeFirst();
    });
    if (!fresh) throw refused(422, "mfa_verification_failed", "This code was already used");
    // What was copied before the code was given is worth nothing after it.
    await ask(({ kysely }) => kysely.deleteFrom("sessions").where("user_id", "=", held.user.id).where("aal", "=", "aal1").execute());
    return { user: (await this.replace(held, "aal2")).user };
  }

  private async unenroll(factorId: string) {
    const { user, aal } = await this.factor(factorId);
    if (secondFactor(user) && aal !== "aal2") throw secondFactorRequired();
    // The database takes every session of the account back to aal1 (builtin_two_factor_removed).
    await ask(({ kysely }) => kysely.deleteFrom("two_factors").where("id", "=", factorId).execute());
    return { id: factorId };
  }

  /**
   * This browser's session may be over already, and then a local logout has what
   * it asked for. If it only went on as another, because another tab changed the
   * password or gave a code, that one ends: its cookie would keep the browser
   * signed in. Everywhere is another matter: only a live session says whose
   * sessions those are, so without one none were ended, and that is an error.
   */
  private async endSession(everywhere: boolean) {
    let held: Held | null = null;
    try {
      held = await this.current();
    } catch (error) {
      if (everywhere || !(error instanceof BuiltinAuthError) || error.status >= 500) throw error;
      const over = readSessionCookie(this.req);
      if (over) await ask(({ kysely }) => kysely.deleteFrom("sessions").where("previous_token", "=", sealedToken(over.value)).execute());
    }
    if (everywhere && !held) throw sessionOver();
    if (held) await endSessions(held, everywhere);
    this.held = Promise.resolve(null);
  }

  readonly auth: SessionAuth = {
    getUser: () => orNobody(answer(async () => ({ user: (await this.required()).user }))),
    signInWithPassword: (credentials) => orNoSession(answer(() => this.signIn(credentials))),
    signOut: async ({ scope }) => ({ error: (await answer(() => this.endSession(scope === "global"))).error }),
    updateUser: ({ email, password, currentPassword }) =>
      orNobody(answer(async () => {
        if (email !== undefined && password === undefined) return this.changeEmail(email.trim().toLowerCase(), currentPassword);
        if (email !== undefined || password === undefined) throw refused(400, "validation_failed", "One thing is changed at a time");
        return this.changePassword(password, currentPassword);
      })),
    signUp: ({ email }) => orNoSession(answer(() => this.signUp(email))),
    resetPasswordForEmail: async (email) => ({
      error: (await answer(async () => {
        requireMail();
        mailReset(email);
      })).error,
    }),
    mailed: {
      completeSignUp: (chosen) => orNoSession(answer(() => this.completeSignUp(chosen))),
      resetPassword: async (chosen) => ({ error: (await answer(() => this.resetPassword(chosen))).error }),
      confirmEmailChange: (token) => orNobody(answer(() => this.confirmEmailChange(token))),
    },

    signInWithOAuth: async ({ options }) => {
      const { data, error } = await answer(() => this.signInAt({ google: true }, options.redirectTo));
      return { data: data ?? { url: null }, error };
    },
    signInWithSSO: ({ domain, options }) => answer(() => this.signInAt({ domain }, options.redirectTo)),
    exchangeCodeForSession: (code) => orNoSession(answer(() => this.finishSignIn(code))),
    setSession: ({ access_token }) => orNoSession(answer(() => this.adopt(access_token))),

    mfa: {
      listFactors: () =>
        answer(async () => {
          const { factors } = (await this.required()).user;
          return { all: factors, totp: factors.filter((factor) => factor.status === "verified") };
        }),
      getAuthenticatorAssuranceLevel: () => answer(async () => levels(await this.required())),
      enroll: ({ friendlyName, currentPassword }) => answer(() => this.enroll(friendlyName, currentPassword)),
      challenge: ({ factorId }) => answer(() => this.challenge(factorId)),
      verify: (attempt) => answer(() => this.verify(attempt)),
      challengeAndVerify: (attempt) => answer(() => this.verify(attempt)),
      unenroll: ({ factorId }) => answer(() => this.unenroll(factorId)),
    },
  };
}

const signedIn = ({ user, token }: Live) => ({ user, session: { access_token: token, refresh_token: token } });
const managedByCompany = () => refused(422, "user_sso_managed", "The account's company manages how it signs in");
function requireMail(): void {
  if (!sendsAuthMail()) throw refused(403, "email_links_unavailable", "This deployment cannot send email");
}
const linkSpent = () => refused(403, "otp_expired", "The link is invalid or has expired");

// auth-js answers some refusals with an empty object rather than null.
async function orNobody<T extends { user: SessionUser }>(work: Promise<Answer<T>>) {
  const { data, error } = await work;
  return { data: data ?? { user: null }, error };
}
async function orNoSession<T extends { user: SessionUser; session: object | null }>(work: Promise<Answer<T>>) {
  const { data, error } = await work;
  return { data: data ?? { user: null, session: null }, error };
}

export function createBuiltinSession(req: Request, res: Response): SessionClient {
  return new BuiltinSession(req, res);
}

export function builtinRequestAuth(): RequestAuth {
  return {
    async verifyToken(token) {
      const { data, error } = await answer(() => sessionOf(token));
      return { user: data?.user ?? null, error };
    },
    async verifyCookieSession(req, res) {
      const client = new BuiltinSession(req, res);
      const { data, error } = await answer(() => client.current());
      return { user: data?.user ?? null, token: data?.token ?? "", error, client };
    },
    assuranceLevel: (token): Promise<AssuranceAnswer> => answer(async () => levels(await sessionOf(token))),
    endSessions: async (token) => ({ error: (await answer(async () => endSessions(await sessionOf(token), true))).error }),
  };
}
