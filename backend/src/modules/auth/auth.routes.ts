// HTTP layer for the auth module.
//
// Everything that genuinely needs req/res lives here: creating the
// cookie-bearing session client, clearing auth cookies, reading the request
// origin, and rendering GoTrue's errors as safe responses. The payload
// schemas, the redirect-URL construction, and the session calls themselves are
// in auth.service.ts.

import { Router, urlencoded, type Request, type RequestHandler, type Response } from "express";
import { createAdminAuth } from "../../lib/auth/admin";
import { authDriver } from "../../lib/auth/driver";
import { createSessionClient } from "../../lib/auth/session";
import type { SessionClient } from "../../lib/auth/types";
import { clearRequestAuthCookies, publicAuthUser } from "../../lib/authSession";
import { ssoConfiguration, ssoDomainSchema } from "../../lib/ssoConfig";
import {
  rateLimitedBody,
  sendInternalError,
  sendUpstreamUnavailable,
} from "../../lib/httpError";
import { envInt } from "../../lib/runtimeConfig";
import { rateLimiter } from "../../lib/rateLimiter";
import { UPSTREAM_UNAVAILABLE_CODE } from "../../lib/reportedUpstreamCodes";
import { isAuthUpstreamFailure } from "../../lib/authUpstream";
import { AppError } from "../../lib/appError";
import {
  DISPOSABLE_EMAIL_DETAIL,
  isDisposableEmail,
} from "../../lib/disposableEmail";
import { reportError, setOperation } from "../../lib/observability/sentry";
import { requestOriginIsWordAddin } from "../../lib/origins";
import { createUserDb, requestDb } from "../../lib/userDb";
import { databaseDriver } from "../../lib/db/driver";
import { sendSessionExpired } from "../../lib/sessionOver";
import { requestsActAsUser } from "../../lib/requestAccessMode";
import { requireAuth } from "../../middleware/auth";
import { asyncRoute, routerErrorHandler } from "../../middleware/asyncRoute";
import { requireTrustedOrigin } from "../../middleware/trustedOrigin";
import {
  applyHandoffSession,
  buildCallbackUrl,
  challengeAndVerifyMfa,
  challengeMfaFactor,
  completePasswordReset,
  completeSignUp,
  confirmEmailChange,
  consumeWordHandoff,
  createFirstAccount,
  servesWithoutSecretKey,
  sessionStandsInDatabase,
  emailSignupOpen,
  SIGNUP_EMAIL_NOT_CONFIGURED_DETAIL,
  SIGNUP_PASSWORD_PATH,
  credentialsSchema,
  currentPasswordSchema,
  currentUser,
  emailSchema,
  enrollMfaFactor,
  exchangeCodeForSession,
  exchangeSchema,
  factorSchema,
  finishAtProvider,
  friendlyNameSchema,
  handoffSchema,
  issueWordHandoff,
  listMfaFactors,
  mailedPasswordSchema,
  mailedTokenSchema,
  mfaAssuranceLevel,
  passwordSchema,
  providerFailureUrl,
  providerQuerySchema,
  samlProviderSchema,
  samlResponseSchema,
  samlServiceProviderMetadata,
  sendPasswordReset,
  browserAuthUrl,
  signInWithPassword,
  signInOptions,
  signInRefusal,
  signOut,
  signUpWithEmail,
  startGoogleOAuth,
  ssoRequestSchema,
  startSsoSignIn,
  unenrollMfaFactor,
  updateEmail,
  updatePassword,
  verificationSchema,
  verifyMfaChallenge,
  signupEmailSchema,
  signupSchema,
} from "./auth.service";
import {
  CODE_DETAILS,
  NOT_AVAILABLE_ON_THIS_DEPLOYMENT,
  describeAuthProviderError,
  describeAuthValidationIssues,
} from "./auth.messages";

export const authRouter = Router();

// The per-IP MFA limiter in app.ts does not stop guesses spread over many
// addresses, so wrong codes are also counted per user. It runs after
// requireAuth, which is what establishes the user id. Every attempt holds a
// place until it is answered, and only a code Auth rejected keeps it: a
// malformed request or an Auth outage does not spend the user's budget.
const mfaVerifyUserLimiter = rateLimiter("auth-mfa-user", {
  windowMs: envInt("RATE_LIMIT_AUTH_MFA_USER_WINDOW_MINUTES", 15) * 60 * 1000,
  max: envInt("RATE_LIMIT_AUTH_MFA_USER_MAX", 10),
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  requestWasSuccessful: (_req, res) => res.locals.mfaCodeRejected !== true,
  keyGenerator: (_req, res) => `user:${String(res.locals.userId)}`,
  message: rateLimitedBody(
    "Too many verification attempts. Please try again later.",
  ),
});

function mfaVerifyError(res: Response, error: unknown) {
  res.locals.mfaCodeRejected =
    describeAuthProviderError(error, "").code === "mfa_verification_failed";
  return authError(res, error);
}

// The current password, asked for again before a new password, address or
// authenticator, is as hard to guess as at the login page. Only the built-in
// sign-in asks, and only a wrong one counts.
const currentPasswordUserLimiter = rateLimiter("auth-current-password-user", {
  windowMs: envInt("RATE_LIMIT_AUTH_ACCOUNT_WINDOW_MINUTES", 15) * 60 * 1000,
  max: envInt("RATE_LIMIT_AUTH_ACCOUNT_MAX", 10),
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  requestWasSuccessful: (_req, res) => res.locals.currentPasswordRejected !== true,
  keyGenerator: (_req, res) => `user:${String(res.locals.userId)}`,
  message: rateLimitedBody("Too many attempts. Please try again later."),
});

function credentialChangeError(res: Response, error: unknown) {
  res.locals.currentPasswordRejected = (error as { code?: unknown } | null)?.code === "current_password_incorrect";
  return authError(res, error);
}

// Google and company logins send people back here (lib/auth/builtin/providers.ts),
// so these come before the check of where a request is from: a company login's
// arrives from its own page. Neither signs anybody in, and a browser that did
// not begin the sign-in can do nothing with what it is given.
const builtinOnly: RequestHandler = (_req, res, next) =>
  authDriver() === "builtin" ? next() : void res.status(404).json({ detail: "Not found" });

async function sendOn(res: Response, arrival: Parameters<typeof finishAtProvider>[0] | null) {
  setOperation("auth.signin");
  res.setHeader("Cache-Control", "private, no-store");
  let page: string;
  try {
    page = arrival ? await finishAtProvider(arrival) : providerFailureUrl("bad_oauth_callback");
  } catch (error) {
    // A person is waiting at this address, for whom JSON is no answer.
    const failure = new AppError("auth.provider_failed", "a sign-in at a provider could not be finished", { cause: error });
    reportError(failure, { tags: { component: "http" } });
    page = providerFailureUrl("bad_oauth_callback");
  }
  res.redirect(303, page);
}

authRouter.get("/callback/google", builtinOnly, asyncRoute(async (req, res) => {
  const query = providerQuerySchema.safeParse(req.query);
  await sendOn(res, query.success ? { google: query.data } : null);
}));

authRouter.post("/sso/saml2/sp/acs/:providerId", builtinOnly, urlencoded({ extended: false, limit: "400kb", inflate: false }), asyncRoute(async (req, res) => {
  const providerId = samlProviderSchema.safeParse(req.params.providerId);
  const response = samlResponseSchema.safeParse(req.body);
  await sendOn(res, providerId.success && response.success ? { saml: providerId.data, response: response.data } : null);
}));

// For the company's administrator: its login takes Mike's side of the setup from here.
authRouter.get("/sso/saml2/sp/metadata", builtinOnly, asyncRoute(async (req, res) => {
  setOperation("auth.options");
  const providerId = samlProviderSchema.safeParse(req.query.providerId);
  const metadata = providerId.success ? await samlServiceProviderMetadata(providerId.data) : null;
  if (!metadata) return res.status(404).json({ detail: "There is no such company login" });
  res.type("application/samlmetadata+xml").send(metadata);
}));

authRouter.use(requireTrustedOrigin);
authRouter.use((_req, res, next) => {
  res.setHeader("Cache-Control", "private, no-store");
  next();
});

function requestOrigin(req: Request): string {
  return new URL(req.get("origin") as string).origin;
}

function callbackUrl(
  req: Request,
  next: unknown,
  fallback: string,
  path = "/auth/callback",
): string {
  return buildCallbackUrl(requestOrigin(req), next, fallback, path);
}

function authError(
  res: Response,
  error: unknown,
  fallback = "Authentication could not be completed.",
) {
  const wire = describeAuthProviderError(error, fallback);
  if (wire.status < 500) {
    return res.status(wire.status).json({ code: wire.code, detail: wire.detail });
  }
  // A server-side failure goes through sendInternalError, the one place a
  // 5xx becomes a Sentry event: reported once, logged, and marked so the
  // response sanitizer does not file it again. GoTrue being unreachable (no
  // answer, or a gateway 502/503/504) is an outage the user can only wait
  // out: 503 upstream_unavailable. A GoTrue 500 is GoTrue failing on
  // something of ours, so it stays a 500.
  const failure = new AppError(
    "auth.supabase_unavailable",
    "unexpected server-side authentication failure",
    { cause: error },
  );
  if (isAuthUpstreamFailure(error)) return sendUpstreamUnavailable(res, failure);
  return sendInternalError(res, failure);
}

const SESSIONS_NOT_REVOKED_MESSAGE =
  "You are signed out on this device, but your other sessions could not be ended. Try again in a few minutes.";

/**
 * How the built-in sign-in refuses to end an account's other sessions for one
 * that has not used the account's authenticator. GoTrue does not ask for that.
 */
const SECOND_FACTOR_REQUIRED = { status: 403, code: "insufficient_aal" } as const;

/**
 * Ask Auth to end the session (or every session). auth-js returns a failed
 * revoke as `{ error }` and throws only for what it does not recognise, so
 * both are read here. A failure is reported once as a warning: a GoTrue that
 * cannot revoke sessions is an outage worth seeing. Returns whether Auth
 * accepted the request, or that it takes a second factor, which is no failure.
 */
async function revokeSessions(
  client: Parameters<typeof signOut>[0],
  scope: "global" | "local",
  label: string,
): Promise<boolean | typeof SECOND_FACTOR_REQUIRED> {
  let cause: unknown;
  try {
    cause = (await signOut(client, scope))?.error ?? null;
  } catch (error) {
    cause = error;
  }
  if (!cause) return true;
  if ((cause as { code?: unknown }).code === SECOND_FACTOR_REQUIRED.code) return SECOND_FACTOR_REQUIRED;
  const failure = new AppError(
    "auth.supabase_unavailable",
    "upstream sign-out failed",
    { cause },
  );
  reportError(failure, { level: "warning", tags: { component: "http" } });
  console.error(`${label} upstream sign-out failed`, failure);
  return false;
}

function invalidBody(
  res: Response,
  issues?: ReadonlyArray<{ path: PropertyKey[]; code: string; message?: string }>,
) {
  res.status(400).json(describeAuthValidationIssues(issues ?? []));
}

function cookieClient(req: Request, res: Response): SessionClient | null {
  const client = res.locals.authClient as SessionClient | undefined;
  if (!client || res.locals.authSource !== "cookie") {
    res.status(401).json({
      code: "cookie_session_required",
      detail: "A cookie-authenticated session is required.",
    });
    return null;
  }
  return client;
}

/** What a client sent as the account's password now. Without a usable one the driver that needs it says so. */
const currentPassword = (req: Request) => currentPasswordSchema.safeParse(req.body?.currentPassword).data;

/** Refuse a route that this deployment's sign-in cannot serve. */
const requires = (feature: Parameters<typeof signInRefusal>[0]): RequestHandler => (_req, res, next) => {
  const refusal = signInRefusal(feature);
  if (!refusal) return next();
  res.status(403).json(refusal);
};

authRouter.post("/login", asyncRoute(async (req, res) => {
  setOperation("auth.signin");
  const parsed = credentialsSchema.safeParse(req.body);
  if (!parsed.success) return invalidBody(res, parsed.error.issues);

  try {
    const client = createSessionClient(req, res);
    const { data, error } = await signInWithPassword(client, parsed.data);
    if (error || !data.user || !data.session) return authError(res, error);
    res.json({ user: publicAuthUser(data.user) });
  } catch (error) {
    authError(res, error);
  }
}));

authRouter.post("/signup", requires("signup"), asyncRoute(async (req, res) => {
  setOperation("auth.signup");
  // Refuse before GoTrue creates an account that can never be confirmed.
  if (!emailSignupOpen()) {
    return res.status(403).json({
      code: "signup_email_not_configured",
      detail: SIGNUP_EMAIL_NOT_CONFIGURED_DETAIL,
    });
  }
  const parsed = signupEmailSchema.safeParse(req.body);
  if (!parsed.success) return invalidBody(res, parsed.error.issues);
  if (isDisposableEmail(parsed.data.email)) {
    return res.status(400).json({
      code: "disposable_email",
      detail: DISPOSABLE_EMAIL_DETAIL,
    });
  }

  try {
    const client = createSessionClient(req, res);
    // The mailed link returns to the page where the password is chosen,
    // which then continues to wherever this sign-up was headed.
    const { data, error } = await signUpWithEmail(
      client,
      parsed.data.email,
      callbackUrl(req, SIGNUP_PASSWORD_PATH, SIGNUP_PASSWORD_PATH),
    );
    if (error || !data.user) return authError(res, error);
    res.status(201).json({
      user: publicAuthUser(data.user),
      requiresEmailConfirmation: !data.session,
    });
  } catch (error) {
    authError(res, error);
  }
}));

// The link of a sign-up that the built-in sign-in mailed, posted by the page it
// opens together with the password chosen there. (Supabase Auth's comes back as
// a code for /exchange, and the password follows on PATCH /password.)
authRouter.post("/signup/confirm", requires("emailLinks"), asyncRoute(async (req, res) => {
  setOperation("auth.signup");
  const parsed = mailedPasswordSchema.safeParse(req.body);
  if (!parsed.success) return invalidBody(res, parsed.error.issues);
  try {
    const { data, error } = await completeSignUp(createSessionClient(req, res), parsed.data);
    if (error || !data.user) return authError(res, error);
    res.json({ user: publicAuthUser(data.user) });
  } catch (error) {
    authError(res, error);
  }
}));

// Which sign-in routes to offer, and whether this instance still needs its
// first account. Public: the login page asks before anyone is signed in.
authRouter.get("/options", asyncRoute(async (_req, res) => {
  setOperation("auth.options");
  try {
    res.json(await signInOptions(createAdminAuth));
  } catch (error) {
    sendInternalError(
      res,
      new AppError("auth.options_failed", "Sign-in options could not be read", {
        cause: error,
      }),
    );
  }
}));

// First-run setup: create the instance's first account and sign it in.
/**
 * A route that has no signed-in user to act as needs the secret key, which
 * the API of a split deployment is never given (docs/deployment.md, "Taking
 * the secret key out of the API process"). Says so: a refusal the deployment
 * chose, so a 4xx with its own code, not a server failure.
 */
function refuseWithoutSecretKey(res: Response): boolean {
  if (!servesWithoutSecretKey()) return false;
  res.status(403).json({
    code: NOT_AVAILABLE_ON_THIS_DEPLOYMENT,
    detail: CODE_DETAILS[NOT_AVAILABLE_ON_THIS_DEPLOYMENT],
  });
  return true;
}

authRouter.post("/setup", asyncRoute(async (req, res) => {
  setOperation("auth.setup");
  // The built-in sign-in makes the first account with its own login for
  // accounts, which whatever serves this route holds: it needs no secret key.
  if (authDriver() !== "builtin" && refuseWithoutSecretKey(res)) return;
  const parsed = signupSchema.safeParse(req.body);
  if (!parsed.success) return invalidBody(res, parsed.error.issues);

  let result: Awaited<ReturnType<typeof createFirstAccount>>;
  try {
    result = await createFirstAccount(createAdminAuth(), parsed.data);
  } catch (error) {
    return sendInternalError(
      res,
      new AppError("auth.setup_failed", "First-run setup could not be completed", {
        cause: error,
      }),
    );
  }
  if (!result.ok) {
    if (result.reason === "auth_error") return authError(res, result.error);
    return res.status(409).json({
      code: "setup_complete",
      detail: "This Mike instance is already set up. Log in instead.",
    });
  }

  try {
    const client = createSessionClient(req, res);
    const { data, error } = await signInWithPassword(client, parsed.data);
    if (error || !data.user || !data.session) return authError(res, error);
    res.status(201).json({ user: publicAuthUser(data.user) });
  } catch (error) {
    authError(res, error);
  }
}));

async function startSso(req: Request, res: Response) {
  try {
    const config = ssoConfiguration();
    if (!config.enabled) {
      return res
        .status(403)
        .json({
          code: "sso_disabled",
          detail: "Single sign-on is not enabled.",
        });
    }
    const parsed = ssoRequestSchema.safeParse(req.body);
    if (!parsed.success) return invalidBody(res);
    const emailDomain = parsed.data.email.slice(
      parsed.data.email.lastIndexOf("@") + 1,
    );
    const parsedDomain = ssoDomainSchema.safeParse(emailDomain);
    if (!parsedDomain.success) return invalidBody(res);
    const domain = parsedDomain.data;
    if (config.allowedDomains && !config.allowedDomains.includes(domain)) {
      return res
        .status(400)
        .json({
          code: "sso_domain_not_allowed",
          detail: "Single sign-on is not available for this domain.",
        });
    }
    const client = createSessionClient(req, res);
    const { data, error } = await startSsoSignIn(
      client,
      domain,
      callbackUrl(req, req.body?.next, "/onboarding/profile"),
    );
    if (error) {
      if (error.status && error.status >= 400 && error.status < 500) {
        return res
          .status(400)
          .json({
            code: "sso_unavailable",
            detail: "Unable to start single sign-on for this domain.",
          });
      }
      throw new Error("SSO provider request failed", { cause: error });
    }
    if (!data?.url) throw new Error("Missing SSO redirect");
    return res.json({ url: data.url });
  } catch (error) {
    // The thrown value stays the cause so the event names what failed
    // (a GoTrue status, a network code) without its message ever leaving.
    return sendInternalError(
      res,
      new AppError("auth.sso_failed", "SSO sign-in could not be started", {
        cause: error,
      }),
    );
  }
}

authRouter.post("/oauth", asyncRoute(async (req, res) => {
  setOperation("auth.signin");
  if (req.body?.provider === "sso") return startSso(req, res);
  if (req.body?.provider !== "google") return invalidBody(res);
  const refusal = signInRefusal("google");
  if (refusal) return res.status(403).json(refusal);
  try {
    const client = createSessionClient(req, res);
    const { data, error } = await startGoogleOAuth(
      client,
      callbackUrl(
        req,
        req.body?.next,
        "/onboarding/profile",
        req.body?.callbackPath === "/oauth-dialog.html"
          ? "/oauth-dialog.html"
          : "/auth/callback",
      ),
    );
    if (error || !data.url) return authError(res, error);
    // The browser follows this URL, so it must name Auth where browsers
    // reach it, not where this server does.
    res.json({ url: browserAuthUrl(data.url) });
  } catch (error) {
    authError(res, error);
  }
}));

authRouter.post("/exchange", asyncRoute(async (req, res) => {
  setOperation("auth.signin");
  const parsed = exchangeSchema.safeParse(req.body);
  if (!parsed.success) return invalidBody(res);
  try {
    const client = createSessionClient(req, res);
    const { data, error } = await exchangeCodeForSession(
      client,
      parsed.data.code,
    );
    if (error || !data.user || !data.session) return authError(res, error);
    if (parsed.data.handoffRequestId) {
      setOperation("auth.handoff");
      if (!requestOriginIsWordAddin(req.get("origin"))) {
        res.status(403).json({
          code: "word_handoff_origin_required",
          detail: "The authentication handoff origin is not allowed.",
        });
        return;
      }
      const handoffTicket = await issueWordHandoff({
        userId: data.user.id,
        requestId: parsed.data.handoffRequestId,
        origin: requestOrigin(req),
        session: data.session,
        // No requireAuth here: the session was just made, so the ticket is
        // stored as its own user rather than with the secret key.
        db:
          requestsActAsUser()
            ? createUserDb(data.session.access_token)
            : undefined,
      });
      res.json({ handoffTicket });
      return;
    }
    res.json({ user: publicAuthUser(data.user) });
  } catch (error) {
    authError(res, error);
  }
}));

authRouter.post("/handoff", asyncRoute(async (req, res) => {
  setOperation("auth.handoff");
  const parsed = handoffSchema.safeParse(req.body);
  if (!parsed.success) return invalidBody(res);
  if (!requestOriginIsWordAddin(req.get("origin"))) {
    res.status(403).json({
      code: "word_handoff_origin_required",
      detail: "The authentication handoff origin is not allowed.",
    });
    return;
  }
  if (refuseWithoutSecretKey(res)) return;

  try {
    const handoff = await consumeWordHandoff({
      ticket: parsed.data.ticket,
      requestId: parsed.data.requestId,
      origin: requestOrigin(req),
    });
    if (!handoff) {
      res.status(400).json({
        code: "invalid_auth_handoff",
        detail: "This authentication handoff is invalid or has expired.",
      });
      return;
    }

    const client = createSessionClient(req, res);
    const { data, error } = await applyHandoffSession(client, {
      accessToken: handoff.accessToken,
      refreshToken: handoff.refreshToken,
    });
    if (
      error ||
      !data.user ||
      !data.session ||
      data.user.id !== handoff.userId
    ) {
      clearRequestAuthCookies(req, res);
      return authError(
        res,
        error,
        "Authentication handoff could not be completed.",
      );
    }
    res.json({ user: publicAuthUser(data.user) });
  } catch (error) {
    authError(res, error, "Authentication handoff could not be completed.");
  }
}));

authRouter.post("/password-reset", requires("emailLinks"), asyncRoute(async (req, res) => {
  setOperation("auth.signin");
  const email = emailSchema.safeParse(req.body?.email);
  if (email.success) {
    try {
      const client = createSessionClient(req, res);
      const { error } = await sendPasswordReset(
        client,
        email.data,
        callbackUrl(req, "/reset-password", "/reset-password"),
      );
      if (error) throw error;
    } catch (error) {
      // Deliberately indistinguishable to prevent account enumeration: the
      // response is the same 204 either way. The failure itself is still
      // worth seeing (GoTrue down, or its mailer), so it is reported, as a
      // warning, with no trace of the address.
      reportError(
        new AppError("auth.password_reset_failed", "password reset request failed", {
          cause: error,
        }),
        { level: "warning", tags: { component: "http" } },
      );
    }
  }
  res.status(204).end();
}));

// The same for a forgotten password's link.
authRouter.post("/password-reset/confirm", requires("emailLinks"), asyncRoute(async (req, res) => {
  setOperation("auth.signin");
  const parsed = mailedPasswordSchema.safeParse(req.body);
  if (!parsed.success) return invalidBody(res, parsed.error.issues);
  try {
    const client = createSessionClient(req, res);
    const { error } = await completePasswordReset(client, parsed.data);
    if (error) return authError(res, error);
    // Whoever this browser was signed in as, it now goes to the login page. The
    // password has changed, so what fails from here on is no error.
    try {
      await revokeSessions(client, "local", "[auth/password-reset]");
    } finally {
      clearRequestAuthCookies(req, res);
    }
    res.status(204).end();
  } catch (error) {
    authError(res, error);
  }
}));

authRouter.get("/session", requireAuth, asyncRoute(async (_req, res) => {
  setOperation("auth.session");
  const client = cookieClient(_req, res);
  if (!client) return;
  // Where requests act as their user, this answer is the database's too:
  // every data route would refuse a session it has ended. On the direct
  // driver requireAuth's own statement has already asked it.
  if (requestsActAsUser() && databaseDriver() !== "postgres" && !(await sessionStandsInDatabase(requestDb(res)))) {
    return void sendSessionExpired(res);
  }
  const { user, error } = await currentUser(client);
  if (error || !user) return authError(res, error);
  res.json({ user: publicAuthUser(user) });
}));

authRouter.post("/logout", asyncRoute(async (req, res) => {
  setOperation("auth.session");
  const scope = req.body?.scope === "global" ? "global" : "local";
  let revoked: Awaited<ReturnType<typeof revokeSessions>> = false;
  try {
    revoked = await revokeSessions(createSessionClient(req, res), scope, "[auth/logout]");
  } finally {
    // Local cookie removal must not depend on the upstream revocation request.
    // Only a refusal leaves the browser signed in: its session goes on, and
    // without the cookie nobody could give the code, or end it here instead.
    if (revoked !== SECOND_FACTOR_REQUIRED) clearRequestAuthCookies(req, res);
  }
  if (revoked === SECOND_FACTOR_REQUIRED) return authError(res, SECOND_FACTOR_REQUIRED);
  // This browser is signed out either way. Someone who asked to end every
  // session must not be told that it happened when it did not.
  if (scope === "global" && !revoked) {
    return res.status(503).json({
      code: UPSTREAM_UNAVAILABLE_CODE,
      detail: SESSIONS_NOT_REVOKED_MESSAGE,
    });
  }
  res.status(204).end();
}));

authRouter.patch("/email", requireAuth, currentPasswordUserLimiter, requires("emailLinks"), asyncRoute(async (req, res) => {
  setOperation("auth.session");
  const email = emailSchema.safeParse(req.body?.email);
  if (!email.success) return invalidBody(res);
  const client = cookieClient(req, res);
  if (!client) return;
  const { data, error } = await updateEmail(
    client,
    email.data,
    callbackUrl(req, req.body?.next, "/settings?emailChange=processed"),
    currentPassword(req),
  );
  if (error || !data.user) return credentialChangeError(res, error);
  res.json({ user: publicAuthUser(data.user) });
}));

// The link mailed to the new address, posted by the page it opens. In a session
// of the account that asked: the link alone says who reads the mailbox, and not
// that they want that account to have their address.
authRouter.post("/email/confirm", requireAuth, requires("emailLinks"), asyncRoute(async (req, res) => {
  setOperation("auth.session");
  const parsed = mailedTokenSchema.safeParse(req.body);
  if (!parsed.success) return invalidBody(res);
  const client = cookieClient(req, res);
  if (!client) return;
  const { data, error } = await confirmEmailChange(client, parsed.data.token);
  if (error || !data.user) return authError(res, error);
  res.json({ user: publicAuthUser(data.user) });
}));

authRouter.patch("/password", requireAuth, currentPasswordUserLimiter, asyncRoute(async (req, res) => {
  setOperation("auth.session");
  const parsed = passwordSchema.safeParse(req.body);
  if (!parsed.success) return invalidBody(res, parsed.error.issues);
  const client = cookieClient(req, res);
  if (!client) return;
  const { data, error } = await updatePassword(client, parsed.data.password, currentPassword(req));
  if (error || !data.user) return credentialChangeError(res, error);
  if (parsed.data.signOut) {
    let revoked = false;
    try {
      revoked = (await revokeSessions(client, "global", "[auth/password]")) === true;
    } finally {
      clearRequestAuthCookies(req, res);
    }
    // The password did change, so this is not an error; the caller is told
    // whether the other sessions were ended as well.
    return res.json({ user: publicAuthUser(data.user), sessionsRevoked: revoked });
  }
  res.json({ user: publicAuthUser(data.user) });
}));

authRouter.get("/mfa/factors", requireAuth, asyncRoute(async (req, res) => {
  setOperation("auth.mfa");
  const client = cookieClient(req, res);
  if (!client) return;
  const { data, error } = await listMfaFactors(client);
  if (error) return authError(res, error);
  res.json(data);
}));

authRouter.get("/mfa/assurance", requireAuth, asyncRoute(async (req, res) => {
  setOperation("auth.mfa");
  const client = cookieClient(req, res);
  if (!client) return;
  const { data, error } = await mfaAssuranceLevel(client);
  if (error) return authError(res, error);
  res.json(data);
}));

authRouter.post("/mfa/enroll", requireAuth, currentPasswordUserLimiter, asyncRoute(async (req, res) => {
  setOperation("auth.mfa");
  const friendlyName = friendlyNameSchema.safeParse(req.body?.friendlyName);
  if (!friendlyName.success) return invalidBody(res);
  const client = cookieClient(req, res);
  if (!client) return;
  const { data, error } = await enrollMfaFactor(client, friendlyName.data, currentPassword(req));
  if (error) return credentialChangeError(res, error);
  res.status(201).json(data);
}));

authRouter.post("/mfa/challenge", requireAuth, asyncRoute(async (req, res) => {
  setOperation("auth.mfa");
  const parsed = factorSchema.safeParse(req.body);
  if (!parsed.success) return invalidBody(res);
  const client = cookieClient(req, res);
  if (!client) return;
  const { data, error } = await challengeMfaFactor(client, parsed.data);
  if (error) return authError(res, error);
  res.json(data);
}));

authRouter.post("/mfa/verify", requireAuth, mfaVerifyUserLimiter, asyncRoute(async (req, res) => {
  setOperation("auth.mfa");
  const parsed = verificationSchema.safeParse(req.body);
  if (!parsed.success || !parsed.data.challengeId) return invalidBody(res);
  const client = cookieClient(req, res);
  if (!client) return;
  const { data, error } = await verifyMfaChallenge(client, {
    factorId: parsed.data.factorId,
    challengeId: parsed.data.challengeId,
    code: parsed.data.code,
  });
  if (error) return mfaVerifyError(res, error);
  res.json({ user: publicAuthUser(data.user) });
}));

authRouter.post("/mfa/challenge-and-verify", requireAuth, mfaVerifyUserLimiter, asyncRoute(async (req, res) => {
  setOperation("auth.mfa");
  const parsed = verificationSchema.safeParse(req.body);
  if (!parsed.success) return invalidBody(res);
  const client = cookieClient(req, res);
  if (!client) return;
  const { data, error } = await challengeAndVerifyMfa(client, {
    factorId: parsed.data.factorId,
    code: parsed.data.code,
  });
  if (error) return mfaVerifyError(res, error);
  res.json({ user: publicAuthUser(data.user) });
}));

authRouter.delete("/mfa/factors/:factorId", requireAuth, asyncRoute(async (req, res) => {
  setOperation("auth.mfa");
  const parsed = factorSchema.safeParse({ factorId: req.params.factorId });
  if (!parsed.success) return invalidBody(res);
  const client = cookieClient(req, res);
  if (!client) return;
  const { data, error } = await unenrollMfaFactor(client, parsed.data);
  if (error) return authError(res, error);
  res.json(data);
}));

authRouter.use(routerErrorHandler("[auth]"));
