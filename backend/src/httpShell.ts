import { createHash } from "node:crypto";
import express, { type Express } from "express";
import cors from "cors";
import helmet from "helmet";
import { ipKeyGenerator } from "express-rate-limit";
import { rateLimitedBody } from "./lib/httpError";
import { configuredAllowedOrigins } from "./lib/origins";
import { rateLimiter } from "./lib/rateLimiter";
import { envInt, trustProxyHops } from "./lib/runtimeConfig";
import { stripApiPathPrefix } from "./middleware/apiPathPrefix";
import { protectInternalErrorResponses } from "./middleware/internalErrorResponse";
import { requestDiagnostics } from "./middleware/requestDiagnostics";
import { authMailboxKey, providerFailureUrl } from "./modules/auth/auth.service";

/**
 * What every HTTP process of the backend that browsers reach puts in front of
 * its routes, and the limits of the sign-in routes: the API (app.ts) and,
 * where sign-in runs as a process of its own, that one (signInApp.ts). Kept
 * here so that the two cannot come to differ.
 */

// Ceiling for JSON API requests. File bytes upload directly to object storage;
// only small upload-session manifests and control requests reach Express.
export const JSON_BODY_LIMIT = "50mb";

export function minutes(value: number): number {
  return value * 60 * 1000;
}

export function hours(value: number): number {
  return minutes(value * 60);
}

export function makeLimiter(options: {
  /** Names the limiter's counts in Redis: unique, and kept between releases. */
  name: string;
  windowMs: number;
  max: number;
  message?: string;
  skip?: (req: express.Request) => boolean;
  keyGenerator?: (req: express.Request) => string;
  skipSuccessfulRequests?: boolean;
  skipFailedRequests?: boolean;
  /** False keeps the RateLimit and Retry-After headers off the response. */
  headers?: boolean;
  handler?: (req: express.Request, res: express.Response) => void;
}) {
  return rateLimiter(options.name, {
    windowMs: options.windowMs,
    max: options.max,
    standardHeaders: options.headers ?? true,
    legacyHeaders: false,
    skip: (req) => req.method === "OPTIONS" || options.skip?.(req) === true,
    keyGenerator: options.keyGenerator,
    skipSuccessfulRequests: options.skipSuccessfulRequests,
    skipFailedRequests: options.skipFailedRequests,
    handler: options.handler,
    // A machine code lets clients classify the failure without parsing
    // prose; the detail stays specific to the lane that was exhausted.
    message: rateLimitedBody(
      options.message ?? "Too many requests. Please try again later.",
    ),
  });
}

/** Proxy trust, request ids, response headers and CORS. First on the application. */
export function mountShell(app: Express): void {
  const isProduction = process.env.NODE_ENV === "production";
  const allowedOrigins = configuredAllowedOrigins();
  app.disable("x-powered-by");
  app.set("trust proxy", trustProxyHops());
  app.use(stripApiPathPrefix(process.env.API_PATH_PREFIX));
  app.use(requestDiagnostics);
  app.use(protectInternalErrorResponses);

  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'none'"],
          baseUri: ["'none'"],
          frameAncestors: ["'none'"],
        },
      },
      crossOriginEmbedderPolicy: false,
      hsts: isProduction
        ? {
            maxAge: 15552000,
            includeSubDomains: true,
          }
        : false,
      referrerPolicy: { policy: "no-referrer" },
    }),
  );

  app.use(
    cors({
      origin: (origin, callback) => {
        // Allow server-to-server requests (no Origin header) and any
        // explicitly listed origin. A disallowed origin resolves to `false`
        // (cors omits the Access-Control-Allow-Origin header and the browser
        // blocks the response) rather than calling back with an Error —
        // throwing here would propagate to Express's default handler and turn
        // every disallowed cross-origin request, including preflight, into an
        // HTTP 500.
        callback(null, !origin || allowedOrigins.has(origin));
      },
      credentials: true,
      allowedHeaders: ["Authorization", "Content-Type"],
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      // The request id is the correlation key between a user report, the
      // access log, and the Sentry event. Browsers hide response headers from
      // cross-origin scripts unless they are listed here, so a dev build or a
      // self-hoster serving the API from another origin could not read it.
      exposedHeaders: ["X-Request-ID"],
    }),
  );
}

const authLoginIpLimiter = makeLimiter({
  name: "auth-login-ip",
  windowMs: minutes(envInt("RATE_LIMIT_AUTH_LOGIN_WINDOW_MINUTES", 15)),
  max: envInt("RATE_LIMIT_AUTH_LOGIN_MAX", 30),
  message: "Too many login attempts. Please try again later.",
  skipSuccessfulRequests: true,
});

// Guesses at one address, whoever makes them.
const authLoginAccountLimiter = makeLimiter({
  name: "auth-login-account",
  windowMs: minutes(envInt("RATE_LIMIT_AUTH_ACCOUNT_WINDOW_MINUTES", 15)),
  max: envInt("RATE_LIMIT_AUTH_ACCOUNT_MAX", 10),
  message: "Too many login attempts. Please try again later.",
  skipSuccessfulRequests: true,
  keyGenerator: (req) => {
    const email =
      typeof req.body?.email === "string"
        ? req.body.email.trim().toLowerCase()
        : "";
    if (!email) {
      return `ip:${ipKeyGenerator(
        req.ip ?? req.socket.remoteAddress ?? "unknown",
      )}`;
    }
    return `email:${createHash("sha256").update(email).digest("hex")}`;
  },
});

const authEmailLimiter = makeLimiter({
  name: "auth-email",
  windowMs: hours(envInt("RATE_LIMIT_AUTH_EMAIL_WINDOW_HOURS", 1)),
  max: envInt("RATE_LIMIT_AUTH_EMAIL_MAX", 10),
  message: "Too many authentication requests. Please try again later.",
});

const authFlowLimiter = makeLimiter({
  name: "auth-flow",
  windowMs: minutes(envInt("RATE_LIMIT_AUTH_FLOW_WINDOW_MINUTES", 15)),
  max: envInt("RATE_LIMIT_AUTH_FLOW_MAX", 30),
  message: "Too many authentication requests. Please try again later.",
});
// Counted apart, so that signing in at a provider uses up no more of the budget
// above than it did. A person is looking at this answer, not a script.
const authLandingLimiter = makeLimiter({
  name: "auth-landing",
  windowMs: minutes(envInt("RATE_LIMIT_AUTH_FLOW_WINDOW_MINUTES", 15)),
  max: envInt("RATE_LIMIT_AUTH_FLOW_MAX", 30),
  handler: (_req, res) => res.redirect(303, providerFailureUrl("over_request_rate_limit")),
});

const authMfaLimiter = makeLimiter({
  name: "auth-mfa",
  windowMs: minutes(envInt("RATE_LIMIT_AUTH_MFA_WINDOW_MINUTES", 15)),
  max: envInt("RATE_LIMIT_AUTH_MFA_MAX", 20),
  message: "Too many verification attempts. Please try again later.",
});

// Supabase Auth counts every message it sends (sign-up confirmation,
// recovery, email change) against ONE hourly budget for the whole instance
// (GOTRUE_RATE_LIMIT_EMAIL_SENT). Sign-up and password reset are anonymous,
// so beyond the per-client limit above, one mailbox is mailed only a few
// times an hour, whatever the client. See docs/deployment.md
// "Authentication mail budget".
//
// A password reset answers 204 whatever happened (auth.routes.ts), so a
// refused one answers 204 with no body too, and without the rate-limit
// headers that would tell a mailbox's count or when it resets. Whether it is
// refused depends only on how often the address was asked for, never on
// whether it has an account. It is not byte-identical to a processed
// request, which also sets the reset flow's cookie.
const answersEveryRequestAlike: express.RequestHandler = (_req, res, next) => {
  res.locals.uniformAuthMailAnswer = true;
  next();
};

const authMailRecipientLimiter = makeLimiter({
  name: "auth-mail-recipient",
  windowMs: hours(1),
  max: envInt("RATE_LIMIT_AUTH_MAIL_RECIPIENT_MAX_PER_HOUR", 5),
  headers: false,
  // A request naming no valid address mails nobody.
  skip: (req) => authMailboxKey(req.body?.email) === null,
  keyGenerator: (req) => `mailbox:${authMailboxKey(req.body?.email)}`,
  // A refused sign-up (closed, an invalid or disposable address, or refused
  // by Auth) sent nothing.
  skipFailedRequests: true,
  handler: (_req, res) => {
    res.setHeader("Cache-Control", "private, no-store");
    if (res.locals.uniformAuthMailAnswer === true) {
      res.status(204).end();
      return;
    }
    res.status(429).json(rateLimitedBody(
      "Too many emails have been requested for this address. Use the newest one, or try again later.",
    ));
  },
});

/** The sign-in routes' limits that go by network address. Before the JSON parser. */
export function mountAuthLimits(app: Express): void {
  app.post("/auth/login", authLoginIpLimiter);
  app.post(["/auth/signup", "/auth/password-reset", "/auth/setup"], authEmailLimiter);
  app.patch("/auth/email", authEmailLimiter);
  app.post(["/auth/oauth", "/auth/exchange", "/auth/handoff"], authFlowLimiter);
  // Where Google and company logins send people back to.
  app.get("/auth/callback/google", authLandingLimiter);
  app.post("/auth/sso/saml2/sp/acs/:providerId", authLandingLimiter);
  // Trading in a link the built-in sign-in mailed. By network only: counted by
  // account, strangers could keep its owner from using theirs.
  app.post(["/auth/signup/confirm", "/auth/password-reset/confirm", "/auth/email/confirm"], authFlowLimiter);
  app.post(
    ["/auth/mfa/verify", "/auth/mfa/challenge-and-verify"],
    authMfaLimiter,
  );
}

/** Those that go by what the request names. After the JSON parser. */
export function mountAuthBodyLimits(app: Express): void {
  // Body-aware account throttling complements the per-IP login limiter. The key
  // is a one-way digest, so email addresses never enter the limiter store.
  app.post("/auth/login", authLoginAccountLimiter);
  // One mailbox count for both routes: the same limiter instance on each.
  app.post("/auth/password-reset", answersEveryRequestAlike, authMailRecipientLimiter);
  app.post("/auth/signup", authMailRecipientLimiter);
}
