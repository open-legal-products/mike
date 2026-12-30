// Business logic for the auth module.
//
// Service layer behind auth.routes.ts. This module owns the request-payload
// schemas, the redirect-URL construction, and every session call the endpoints
// make. It never touches req/res: the cookie-bearing session client is
// created by the route (that needs req/res to read and write cookies) and
// handed in, and every function returns GoTrue's own `{ data, error }` shape
// so the route keeps mapping failures exactly as it always has.
//
// The client comes from `lib/auth/`: Supabase GoTrue, or the built-in driver
// (AUTH_DRIVER), which cannot do everything GoTrue does (signInRefusal).
// First-run setup uses the admin half (`auth: AdminAuth`). The cookie/session
// primitives themselves stay in lib/ because middleware/auth depends on them.

import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import {
  CODE_DETAILS,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  PASSWORD_TOO_LONG_DETAIL,
} from "./auth.messages";
import { authDriver, sendsAuthMail } from "../../lib/auth/driver";
import { providerLandings } from "../../lib/auth/session";
import type { AdminAuth, SessionClient, SessionTokens, SessionUser } from "../../lib/auth/types";
import { consumeAuthHandoff, issueAuthHandoff } from "../../lib/authHandoff";
import { apiRunsWithoutWorkers, dbAccessMode } from "../../lib/dbAccessMode";
import { isSessionOver } from "../../lib/sessionOver";
import type { Db } from "../../lib/supabase";
import { googleSignIn, signUpClosed, supabaseSessionConfiguration } from "../../lib/runtimeConfig";
import { ssoConfiguration } from "../../lib/ssoConfig";

// ---------------------------------------------------------------------------
// Request payload schemas
// ---------------------------------------------------------------------------

export const emailSchema = z.string().trim().email().max(320);

/**
 * A one-way key for the mailbox an anonymous request would have Auth mail,
 * or null when `value` is not an address. Lower-cased as Auth stores it, and
 * without a "+tag", which reaches the same mailbox. For rate limiting only:
 * the address itself never enters a limiter store.
 */
export function authMailboxKey(value: unknown): string | null {
  const parsed = emailSchema.safeParse(value);
  if (!parsed.success) return null;
  const address = parsed.data.toLowerCase();
  const at = address.lastIndexOf("@");
  const mailbox = address.slice(0, at).replace(/\+.*$/, "") + address.slice(at);
  return createHash("sha256").update(mailbox).digest("hex");
}

/**
 * The 72 is bcrypt's limit on its INPUT IN BYTES, not in characters. A
 * `.max(72)` here counts UTF-16 code units, so a 60-character passphrase
 * with accents or an emoji passes this check and is then rejected by
 * GoTrue — the failure a user cannot explain. The clients count the same
 * bytes (`isPasswordTooLong` in frontend/src/app/components/auth/
 * passwordPolicy.ts), so both sides agree on which passwords are legal.
 *
 * The character cap that remains is only a work bound: anything that hits
 * it is over the byte limit too, and gets the same sentence.
 */
const PASSWORD_CHARACTER_GUARD = 1024;

function passwordField(minimumCharacters: number) {
  return z
    .string()
    .min(minimumCharacters)
    .max(PASSWORD_CHARACTER_GUARD)
    .superRefine((value, ctx) => {
      if (Buffer.byteLength(value, "utf8") <= PASSWORD_MAX_LENGTH) return;
      ctx.addIssue({
        code: "too_big",
        origin: "string",
        maximum: PASSWORD_MAX_LENGTH,
        inclusive: true,
        message: PASSWORD_TOO_LONG_DETAIL,
      });
    });
}

/**
 * Sign-in validates presence only. The policy (10 characters, 72 bytes)
 * governs passwords we are about to SET; an existing account may hold one
 * set under main's earlier 8-character rule, by an admin, or before GoTrue
 * refused >72 bytes (bcrypt compares only the first 72, so it still
 * matches). Rejecting those here would lock their owners out with a
 * message telling them to change a password they cannot reach. GoTrue is
 * the only judge of a match; the 4096 cap is just a request-size bound.
 */
export const credentialsSchema = z.object({
  email: emailSchema,
  password: z.string().min(1).max(4096),
});
/** First-run setup applies the length policy; login accepts whatever was set. */
export const signupSchema = credentialsSchema.extend({
  password: passwordField(PASSWORD_MIN_LENGTH),
});
/** Sign-up takes an address only; the password is set after confirming it. */
export const signupEmailSchema = z.object({ email: emailSchema });
export const handoffRequestIdSchema = z
  .string()
  .trim()
  .min(16)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/);
export const exchangeSchema = z.object({
  code: z.string().trim().min(1).max(4096),
  handoffRequestId: handoffRequestIdSchema.optional(),
});
export const handoffSchema = z.object({
  ticket: z
    .string()
    .trim()
    .min(32)
    .max(256)
    .regex(/^[A-Za-z0-9_-]+$/),
  requestId: handoffRequestIdSchema,
});
export const passwordSchema = z.object({
  password: passwordField(PASSWORD_MIN_LENGTH),
  signOut: z.boolean().optional(),
});
/** A link the built-in sign-in mailed, traded in with the password it is for. */
export const mailedTokenSchema = z.object({ token: z.string().min(1).max(256) });
export const mailedPasswordSchema = mailedTokenSchema.extend({ password: passwordField(PASSWORD_MIN_LENGTH) });
export const factorSchema = z.object({ factorId: z.string().uuid() });
export const verificationSchema = factorSchema.extend({
  code: z
    .string()
    .trim()
    .regex(/^\d{6}$/),
  challengeId: z.string().uuid().optional(),
});
export const friendlyNameSchema = z.string().trim().min(1).max(100);
/** Checked like the one at login: whatever was set, and the driver judges it. */
export const currentPasswordSchema = credentialsSchema.shape.password;

export type Credentials = z.infer<typeof credentialsSchema>;

// ---------------------------------------------------------------------------
// Redirect targets
// ---------------------------------------------------------------------------

/**
 * Only same-site absolute paths survive; anything else falls back. Blocks
 * protocol-relative (`//evil`), backslash, and control-character payloads
 * from riding along as an open redirect.
 */
export function safeNext(value: unknown, fallback: string): string {
  if (typeof value !== "string" || !value.startsWith("/")) return fallback;
  if (
    value.startsWith("//") ||
    value.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    return fallback;
  }
  return value;
}

/** The email/OAuth callback URL for a request that arrived from `origin`. */
export function buildCallbackUrl(
  origin: string,
  next: unknown,
  fallback: string,
  path = "/auth/callback",
): string {
  const url = new URL(path, origin);
  url.searchParams.set("next", safeNext(next, fallback));
  return url.toString();
}

// ---------------------------------------------------------------------------
// Session calls
// ---------------------------------------------------------------------------

export function signInWithPassword(
  client: SessionClient,
  credentials: Credentials,
) {
  return client.auth.signInWithPassword(credentials);
}

/** Where a sign-up's confirmation link lands: the page that sets the password. */
export const SIGNUP_PASSWORD_PATH = "/signup/password";

/**
 * Start a sign-up for an address. Nobody chooses a password here.
 *
 * GoTrue keeps the first password of an unconfirmed account when the same
 * address signs up again, so a password taken at sign-up could belong to
 * someone who never saw the mailbox. The pending account instead gets a
 * random password that is never returned or stored, and the person who opens
 * the mailed link chooses theirs on /signup/password, signed in by that link.
 * Until then no one can sign in to the account with a password.
 */
export function signUpWithEmail(
  client: SessionClient,
  email: string,
  emailRedirectTo: string,
) {
  return client.auth.signUp({
    email,
    password: randomBytes(32).toString("base64url"),
    // Sends the app back to /signup/password until one is chosen.
    options: { emailRedirectTo, data: { password_pending: true } },
  });
}

export function startGoogleOAuth(client: SessionClient, redirectTo: string) {
  return client.auth.signInWithOAuth({
    provider: "google",
    options: { redirectTo, skipBrowserRedirect: true },
  });
}

/**
 * The address a BROWSER uses for a URL Auth's client built.
 *
 * The client builds the Google start URL from SUPABASE_URL, which is where
 * this server reaches Auth. In the bundled Compose stack that is the
 * gateway's internal listener (http://gateway:8001), a name no browser can
 * resolve. When SUPABASE_PUBLIC_URL says where browsers reach Auth, a URL
 * under SUPABASE_URL is moved there, keeping its path and query (the PKCE
 * challenge is in the query). Anything else is returned unchanged, as is
 * everything when SUPABASE_PUBLIC_URL is unset: a hosted project has one
 * address for both.
 */
export function browserAuthUrl(
  url: string,
  env: { SUPABASE_URL?: string; SUPABASE_PUBLIC_URL?: string } = process.env,
): string {
  const internal = httpBase(env.SUPABASE_URL);
  const external = httpBase(env.SUPABASE_PUBLIC_URL);
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return url;
  }
  if (!internal || !external || target.origin !== internal.origin) return url;
  // Origins are compared parsed: the client drops a default port
  // (https://auth.internal:443 becomes https://auth.internal), so the
  // strings need not match.
  const under =
    target.pathname === internal.path ||
    target.pathname.startsWith(`${internal.path}/`);
  if (!under) return url;
  if (internal.origin === external.origin && internal.path === external.path) {
    return url;
  }
  return (
    external.origin +
    external.path +
    target.pathname.slice(internal.path.length) +
    target.search +
    target.hash
  );
}

/** An http(s) base address as its origin and its path without a trailing slash. */
function httpBase(value: string | undefined): { origin: string; path: string } | null {
  if (!value?.trim()) return null;
  try {
    const parsed = new URL(value.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return { origin: parsed.origin, path: parsed.pathname.replace(/\/+$/, "") };
  } catch {
    return null;
  }
}

export const ssoRequestSchema = z.object({
  provider: z.literal("sso"),
  email: z.string().trim().toLowerCase().email().max(320),
});

export function startSsoSignIn(
  client: SessionClient,
  domain: string,
  redirectTo: string,
) {
  return client.auth.signInWithSSO({
    domain,
    options: { redirectTo, skipBrowserRedirect: true },
  });
}

export function exchangeCodeForSession(client: SessionClient, code: string) {
  return client.auth.exchangeCodeForSession(code);
}

/** Mint a one-shot ticket the Word add-in trades for a cookie session. */
export function issueWordHandoff(args: {
  userId: string;
  requestId: string;
  origin: string;
  session: SessionTokens;
  /** Acts as the user the session belongs to (DB_ACCESS_MODE=user). */
  db?: Db;
}) {
  return issueAuthHandoff(args);
}

/** Redeem that ticket. Returns null when it is unknown, used, or expired. */
export function consumeWordHandoff(args: {
  ticket: string;
  requestId: string;
  origin: string;
}) {
  return consumeAuthHandoff(args);
}

export function applyHandoffSession(
  client: SessionClient,
  tokens: { accessToken: string; refreshToken: string },
) {
  return client.auth.setSession({
    access_token: tokens.accessToken,
    refresh_token: tokens.refreshToken,
  });
}

export function sendPasswordReset(
  client: SessionClient,
  email: string,
  redirectTo: string,
) {
  return client.auth.resetPasswordForEmail(email, { redirectTo });
}

export async function currentUser(
  client: SessionClient,
): Promise<{ user: SessionUser | null; error: unknown }> {
  const { data, error } = await client.auth.getUser();
  return { user: data.user, error };
}

export function signOut(client: SessionClient, scope: "global" | "local") {
  return client.auth.signOut({ scope });
}

export function updateEmail(
  client: SessionClient,
  email: string,
  emailRedirectTo: string,
  currentPassword?: string,
) {
  return client.auth.updateUser({ email, ...withCurrentPassword(currentPassword) }, { emailRedirectTo });
}

/** What a link is answered with that this deployment's sign-in never mailed. */
const NOT_OUR_LINK = { message: "No such link", status: 403, code: "otp_expired" };

/** Confirm a sign-up with its mailed link, choose the account's password, and sign in. */
export async function completeSignUp(client: SessionClient, chosen: z.infer<typeof mailedPasswordSchema>) {
  return (await client.auth.mailed?.completeSignUp(chosen)) ?? { data: { user: null, session: null }, error: NOT_OUR_LINK };
}

/**
 * Choose a new password with a mailed link. Nobody is signed in by it: this
 * browser, whoever was using it, is signed out along with the account's others.
 */
export async function completePasswordReset(client: SessionClient, chosen: z.infer<typeof mailedPasswordSchema>) {
  return (await client.auth.mailed?.resetPassword(chosen)) ?? { error: NOT_OUR_LINK };
}

/** Make the change of address its mailed link is for. */
export async function confirmEmailChange(client: SessionClient, token: string) {
  return (await client.auth.mailed?.confirmEmailChange(token)) ?? { data: { user: null }, error: NOT_OUR_LINK };
}

/**
 * Where the backend signs people in itself, a new password, address or
 * authenticator takes the current password (lib/auth/builtin/session.ts, proveOwner). GoTrue
 * has its own rules, and is not sent it.
 */
const withCurrentPassword = (currentPassword: string | undefined) =>
  authDriver() === "builtin" ? { currentPassword } : {};

export function updatePassword(client: SessionClient, password: string, currentPassword?: string) {
  return client.auth.updateUser({ password, data: { password_pending: false }, ...withCurrentPassword(currentPassword) });
}

export function listMfaFactors(client: SessionClient) {
  return client.auth.mfa.listFactors();
}

export function mfaAssuranceLevel(client: SessionClient) {
  return client.auth.mfa.getAuthenticatorAssuranceLevel();
}

export function enrollMfaFactor(
  client: SessionClient,
  friendlyName: string,
  currentPassword?: string,
) {
  return client.auth.mfa.enroll({ factorType: "totp", friendlyName, ...withCurrentPassword(currentPassword) });
}

export function challengeMfaFactor(
  client: SessionClient,
  args: { factorId: string },
) {
  return client.auth.mfa.challenge(args);
}

export function verifyMfaChallenge(
  client: SessionClient,
  args: { factorId: string; challengeId: string; code: string },
) {
  return client.auth.mfa.verify(args);
}

export function challengeAndVerifyMfa(
  client: SessionClient,
  args: { factorId: string; code: string },
) {
  return client.auth.mfa.challengeAndVerify(args);
}

export function unenrollMfaFactor(
  client: SessionClient,
  args: { factorId: string },
) {
  return client.auth.mfa.unenroll(args);
}

// ---------------------------------------------------------------------------
// Sign-in options and first-run setup
// ---------------------------------------------------------------------------

/**
 * First-run setup is offered only where the deployment asks for it
 * (backend/scripts/vercel-start.sh sets MIKE_FIRST_RUN_SETUP=true): an
 * install that creates its accounts some other way never exposes it.
 */
export function firstRunSetupEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MIKE_FIRST_RUN_SETUP?.trim().toLowerCase() === "true";
}

/**
 * Whether people can sign up with email and password. A deployment that
 * uses first-run setup starts on a Supabase project that cannot send them a
 * working confirmation email (no Site URL for this deployment, and a mailer
 * that delivers only to the project's own team), so sign-up stays closed
 * there until the operator configures email and sets
 * MIKE_SIGNUP_EMAIL_CONFIGURED=true (docs/vercel.md). The built-in sign-in
 * mails its own links, so there SMTP_HOST decides, and AUTH_SIGNUP_DISABLED.
 * Every other install is unchanged.
 */
export function emailSignupOpen(env: NodeJS.ProcessEnv = process.env): boolean {
  if (authDriver(env) === "builtin") return sendsAuthMail(env) && !signUpClosed(env);
  if (!firstRunSetupEnabled(env)) return true;
  return env.MIKE_SIGNUP_EMAIL_CONFIGURED?.trim().toLowerCase() === "true";
}

/** The sentence a would-be user sees while sign-up is closed. */
export const SIGNUP_EMAIL_NOT_CONFIGURED_DETAIL =
  "Sign-up isn't open on this Mike deployment yet, because it can't send " +
  "confirmation emails. Ask the person who set it up to configure email, or " +
  "log in if you already have an account.";

const PROVIDER_SETTINGS_TTL_MS = 60_000;
let cachedGoogleEnabled: { value: boolean; expiresAt: number } | undefined;

/**
 * Whether Supabase Auth has the Google provider switched on, from GoTrue's
 * public settings endpoint. Cached for a minute. When the answer cannot be
 * read the button stays visible, as it always was, rather than hiding a
 * provider that may well work.
 */
async function googleSignInEnabled(fetchImpl: typeof fetch): Promise<boolean> {
  const now = Date.now();
  if (cachedGoogleEnabled && cachedGoogleEnabled.expiresAt > now) {
    return cachedGoogleEnabled.value;
  }
  let value = true;
  try {
    const { url, key } = supabaseSessionConfiguration();
    const response = await fetchImpl(`${url.replace(/\/+$/, "")}/auth/v1/settings`, {
      headers: { apikey: key },
      signal: AbortSignal.timeout(5_000),
    });
    if (response.ok) {
      const settings = (await response.json()) as { external?: { google?: unknown } };
      value = settings.external?.google === true;
    }
  } catch {
    // Unknown: keep the button (see above).
  }
  cachedGoogleEnabled = { value, expiresAt: now + PROVIDER_SETTINGS_TTL_MS };
  return value;
}

/** Test seam: forget the cached provider settings. */
export function resetSignInOptionsCache(): void {
  cachedGoogleEnabled = undefined;
}

export type SignInOptions = {
  google: boolean;
  sso: boolean;
  setupRequired: boolean;
  /** False while email sign-up cannot work (see emailSignupOpen). */
  signup: boolean;
  /** False where the deployment cannot email links: no password reset. Absent otherwise. */
  emailLinks?: false;
};

const CREATED_BY_THE_OPERATOR = {
  code: "signup_disabled",
  detail: "Accounts on this Mike deployment are created by the person who runs it. Ask them to create yours.",
} as const;

/**
 * What the built-in sign-in does only where the operator has set it up
 * (docs/plain-postgres.md): mail links, once it has a mail server, and with them
 * let people sign up, unless that is closed; and sign in through Google.
 */
const BUILTIN_REFUSALS = {
  signup: CREATED_BY_THE_OPERATOR,
  google: { code: "provider_disabled", detail: CODE_DETAILS.provider_disabled },
  emailLinks: { code: "email_links_unavailable", detail: CODE_DETAILS.email_links_unavailable },
} as const;
const SET_UP: Record<keyof typeof BUILTIN_REFUSALS, () => boolean> = {
  signup: () => emailSignupOpen(),
  google: () => googleSignIn() !== null,
  emailLinks: () => sendsAuthMail(),
};

/** Why this deployment's sign-in does not offer `feature`, or null when it does. */
export function signInRefusal(
  feature: keyof typeof BUILTIN_REFUSALS,
): { code: string; detail: string } | null {
  if (authDriver() !== "builtin" || SET_UP[feature]()) return null;
  return BUILTIN_REFUSALS[feature];
}

/**
 * Which sign-in routes the login page should offer, and whether this
 * instance still needs its first account. `auth` may be a getter: only
 * first-run setup reads Auth's user list, which needs the secret key, so a
 * deployment without first-run setup never builds that client here.
 */
export async function signInOptions(
  auth: AdminAuth | (() => AdminAuth),
  fetchImpl: typeof fetch = fetch,
): Promise<SignInOptions> {
  const builtin = authDriver() === "builtin";
  const [google, setupRequired] = await Promise.all([
    builtin ? googleSignIn() !== null : googleSignInEnabled(fetchImpl),
    // An API without the secret key cannot ask Supabase Auth whether anybody
    // has an account, and refuses POST /auth/setup: it never sends the login
    // page to a setup it would not serve (firstRunSetupNotice).
    !builtin && servesWithoutSecretKey() ? false : instanceSetupAvailable(auth),
  ]);
  return {
    google,
    sso: ssoConfiguration().enabled,
    setupRequired,
    signup: emailSignupOpen(),
    ...(builtin && !sendsAuthMail() ? { emailLinks: false as const } : {}),
  };
}

// ---------------------------------------------------------------------------
// Back from Google or a company login (the built-in sign-in)
// ---------------------------------------------------------------------------

/** What an identity provider posts. Bounded by the route's body parser. */
export const samlResponseSchema = z.object({ SAMLResponse: z.string().min(1), RelayState: z.string().max(512).optional() });
export const samlProviderSchema = z.string().max(300).regex(/^[a-z0-9][a-z0-9-]*$/);
/** What Google adds to the address, one value each. */
export const providerQuerySchema = z.record(z.string(), z.string());

type Arrival = { google: z.infer<typeof providerQuerySchema> } | { saml: string; response: z.infer<typeof samlResponseSchema> };

/**
 * The page to send somebody on to who is back from a provider: the one their
 * sign-in began at, with a code for POST /auth/exchange, or with why not, in the
 * words the Word add-in's window shows. The web app has its own for the code.
 */
export async function finishAtProvider(arrival: Arrival): Promise<string> {
  const landed = "google" in arrival
    ? await providerLandings.google(arrival.google)
    : await providerLandings.saml(arrival.saml, arrival.response);
  if ("code" in landed && landed.to) return withQuery(landed.to, { code: landed.code });
  return providerFailureUrl("refusal" in landed ? landed.refusal : "bad_oauth_callback", landed.to);
}

/** Null when there is no such company login. */
export const samlServiceProviderMetadata = (providerId: string) => providerLandings.samlMetadata(providerId);

export function providerFailureUrl(code: string, to: string | null = null): string {
  const page = to ?? new URL("/auth/callback", process.env.FRONTEND_URL?.trim() || "http://localhost:3000").toString();
  return withQuery(page, { error: "sign_in_failed", error_code: code, error_description: CODE_DETAILS[code] ?? CODE_DETAILS.bad_oauth_callback });
}

function withQuery(page: string, values: Record<string, string>): string {
  const url = new URL(page);
  for (const [name, value] of Object.entries(values)) url.searchParams.set(name, value);
  return url.toString();
}

/**
 * Whether the database still has the session `db` acts for. Through Supabase
 * the request gate lets the one call requireAuth makes pass without looking
 * the session up, so a session Supabase Auth still answers for can be one the
 * database refuses (past `not_after`). Reading the caller's own profile is
 * the cheapest statement the gate does look it up for, and one it spares a
 * session that still owes its second factor.
 */
export async function sessionStandsInDatabase(db: Db): Promise<boolean> {
  const { error } = await db.from("user_profiles").select("user_id").limit(1);
  return !isSessionOver(error);
}

/**
 * True in the API of a split deployment on Supabase Auth, which holds no
 * secret key (DB_ACCESS_MODE=user, WORKERS_MODE=none): what needs Supabase
 * Auth's administration outside a signed-in request cannot be served there.
 */
export function servesWithoutSecretKey(env: NodeJS.ProcessEnv = process.env): boolean {
  return dbAccessMode(env) === "user" && apiRunsWithoutWorkers(env) && !env.SUPABASE_SECRET_KEY?.trim();
}

/**
 * What to say once at startup where MIKE_FIRST_RUN_SETUP is on and this
 * process cannot offer it, or null.
 */
export function firstRunSetupNotice(env: NodeJS.ProcessEnv = process.env): string | null {
  if (authDriver() === "builtin" || !firstRunSetupEnabled(env) || !servesWithoutSecretKey(env)) return null;
  return "[startup] MIKE_FIRST_RUN_SETUP is set, but this process holds no secret key and cannot offer first-run setup (DB_ACCESS_MODE=user, WORKERS_MODE=none): /auth/options answers setupRequired false and POST /auth/setup is refused. Create the first account before switching, or in Supabase Auth itself (docs/deployment.md, \"The first account without the secret key\").";
}

/** True while first-run setup is enabled and nobody has an account yet. */
export async function instanceSetupAvailable(auth: AdminAuth | (() => AdminAuth)): Promise<boolean> {
  if (!firstRunSetupEnabled()) return false;
  return !(await instanceHasAccounts(typeof auth === "function" ? auth() : auth));
}

/** Asks GoTrue for at most one user: any answer at all means setup is done. */
async function instanceHasAccounts(auth: AdminAuth): Promise<boolean> {
  const { data, error } = await auth.listUsers({ page: 1, perPage: 1 });
  if (error) throw error;
  return data.users.length > 0;
}

export type FirstAccountResult =
  | { ok: true }
  | { ok: false; reason: "unavailable" | "taken" }
  | { ok: false; reason: "auth_error"; error: unknown };

/**
 * Create the instance's first account, confirmed, through the Auth admin
 * API. A Marketplace Supabase project cannot email a confirmation link to
 * anyone outside its own team, so this one account is confirmed directly;
 * every later sign-up goes through the normal confirmation email.
 *
 * Offered only while the instance has no account. With Supabase Auth, two
 * requests arriving in the same instant on a brand-new deployment could both
 * pass that check and each create an account. That is accepted: the first account has no
 * special rights, and closing the gap would need a database claim that
 * every Mike deployment would carry for a one-time Vercel step.
 */
export async function createFirstAccount(
  auth: AdminAuth,
  credentials: Credentials,
): Promise<FirstAccountResult> {
  if (!firstRunSetupEnabled()) return { ok: false, reason: "unavailable" };
  if (await instanceHasAccounts(auth)) return { ok: false, reason: "taken" };

  const { error } = await auth.createUser({
    email: credentials.email,
    password: credentials.password,
    email_confirm: true,
  });
  if (!error) return { ok: true };
  // Two at once: the built-in sign-in lets one of them make it.
  if (await instanceHasAccounts(auth)) return { ok: false, reason: "taken" };
  return { ok: false, reason: "auth_error", error };
}
