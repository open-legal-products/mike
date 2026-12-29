import "dotenv/config";
import { rateLimitedBody } from "./lib/httpError";
import { createHash } from "node:crypto";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import { ipKeyGenerator } from "express-rate-limit";
import { chatRouter } from "./modules/chat/chat.routes";
import { wordChatRouter } from "./modules/word-chat/wordChat.routes";
import { projectsRouter } from "./modules/projects/projects.routes";
import { orgsRouter } from "./modules/orgs/orgs.routes";
import { projectChatRouter } from "./modules/project-chat/projectChat.routes";
import { documentsRouter } from "./modules/documents/documents.routes";
import { libraryRouter } from "./modules/library/library.routes";
import { tabularRouter } from "./modules/tabular/tabular.routes";
import { skillsRouter } from "./modules/skills/skills.routes";
import { quickActionsRouter } from "./modules/quick-actions/quickActions.routes";
import { skillAddonsRouter } from "./modules/skills/skillAddons.routes";
import { userRouter } from "./modules/user/user.routes";
import { modelsRouter } from "./modules/models/models.routes";
import {
  blobUploadHandler,
  downloadsRouter,
} from "./modules/downloads/downloads.routes";
import { sourceDocumentsRouter } from "./modules/source-documents/sourceDocuments.routes";
import { auditRouter } from "./modules/audit/audit.routes";
import { usageRouter } from "./modules/usage/usage.routes";
import { authRouter } from "./modules/auth/auth.routes";
import { authMailboxKey } from "./modules/auth/auth.service";
import { uploadSessionsRouter } from "./modules/uploads/uploads.routes";
import {
  projectMemoryRouter,
  userMemoryRouter,
} from "./modules/memory/memory.routes";
import { playbooksRouter } from "./modules/playbooks/playbooks.routes";
import { runsRouter } from "./modules/runs/runs.routes";
import { a2aRouter, sendAgentCard } from "./modules/a2a/a2a.routes";
import { manifestPublicKey } from "./lib/manifestSigning";
import {
  handleUnhandledError,
  protectInternalErrorResponses,
} from "./middleware/internalErrorResponse";
import { configuredAllowedOrigins } from "./lib/origins";
import { rateLimiter } from "./lib/rateLimiter";
import { envInt } from "./lib/runtimeConfig";
import { stripApiPathPrefix } from "./middleware/apiPathPrefix";
import { requestDiagnostics } from "./middleware/requestDiagnostics";

export const app = express();
const isProduction = process.env.NODE_ENV === "production";

// Ceiling for JSON API requests. File bytes upload directly to object storage;
// only small upload-session manifests and control requests reach Express.
const JSON_BODY_LIMIT = "50mb";

function minutes(value: number): number {
  return value * 60 * 1000;
}

function hours(value: number): number {
  return minutes(value * 60);
}

function makeLimiter(options: {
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

// The Word tool-result return channel gets its own lane: an edit-heavy turn
// makes one POST per forwarded tool call, and letting those drain the shared
// 300-request budget (per office NAT egress IP) turns a 429 into a full
// tool-deadline stall per call inside a held SSE stream.
const TOOL_RESULT_PATH = "/word-chat/tool-result";

// Path prefix of the filesystem driver's signed blob PUT, used both to give it
// its own rate-limit lane and to keep it out of the shared one.
const BLOB_UPLOAD_PREFIX = "/download/signed/";

const generalLimiter = makeLimiter({
  name: "general",
  windowMs: minutes(envInt("RATE_LIMIT_GENERAL_WINDOW_MINUTES", 15)),
  max: envInt("RATE_LIMIT_GENERAL_MAX", 300),
  // Upload status polling has its own authenticated per-user limiter. Keep it
  // and the dedicated Word tool-result lane out of the shared IP budget.
  skip: (req) =>
    req.path === TOOL_RESULT_PATH ||
    req.path === "/upload-sessions" ||
    req.path.startsWith("/upload-sessions/") ||
    (req.method === "PUT" && req.path.startsWith(BLOB_UPLOAD_PREFIX)),
});

// The filesystem storage driver's signed PUT (see downloads.routes.ts) is the
// local-mode stand-in for a direct browser upload to object storage — which,
// on every other deployment, never reaches this process at all. Leaving it on
// the shared 300-request budget would mean one 50-file drag-and-drop spending a
// sixth of a user's whole quota, so it gets its own generous lane instead, the
// same way the upload-session endpoints do. Still bounded: a stolen or replayed
// token cannot be used to hammer the disk indefinitely.
const blobUploadLimiter = makeLimiter({
  name: "blob-upload",
  windowMs: minutes(envInt("RATE_LIMIT_BLOB_UPLOAD_WINDOW_MINUTES", 15)),
  max: envInt("RATE_LIMIT_BLOB_UPLOAD_MAX", 1000),
  message: "Too many uploads. Please try again later.",
});

const toolResultLimiter = makeLimiter({
  name: "tool-result",
  windowMs: minutes(envInt("RATE_LIMIT_TOOL_RESULT_WINDOW_MINUTES", 15)),
  max: envInt("RATE_LIMIT_TOOL_RESULT_MAX", 2000),
  message: "Too many tool results. Please try again later.",
});

const chatLimiter = makeLimiter({
  name: "chat",
  windowMs: minutes(envInt("RATE_LIMIT_CHAT_WINDOW_MINUTES", 15)),
  max: envInt("RATE_LIMIT_CHAT_MAX", 30),
  message: "Too many chat requests. Please try again later.",
});

const chatCreateLimiter = makeLimiter({
  name: "chat-create",
  windowMs: minutes(envInt("RATE_LIMIT_CHAT_CREATE_WINDOW_MINUTES", 15)),
  max: envInt("RATE_LIMIT_CHAT_CREATE_MAX", 60),
});

const exportLimiter = makeLimiter({
  name: "export",
  windowMs: hours(envInt("RATE_LIMIT_EXPORT_WINDOW_HOURS", 1)),
  max: envInt("RATE_LIMIT_EXPORT_MAX", 10),
  message: "Too many export requests. Please try again later.",
  // The limiter runs before the router's requireAuth, so without this a
  // request that is refused (no session, no access to the project) would
  // spend the budget of everyone behind the same address.
  skipFailedRequests: true,
});

const skillImportLimiter = makeLimiter({
  name: "skill-import",
  windowMs: hours(envInt("RATE_LIMIT_UPLOAD_WINDOW_HOURS", 1)),
  max: envInt("RATE_LIMIT_UPLOAD_MAX", 50),
  message: "Too many skill imports. Please try again later.",
});

const playbookImportLimiter = makeLimiter({
  name: "playbook-import",
  windowMs: hours(envInt("RATE_LIMIT_UPLOAD_WINDOW_HOURS", 1)),
  max: envInt("RATE_LIMIT_UPLOAD_MAX", 50),
  message: "Too many playbook imports. Please try again later.",
});

const dataDeleteLimiter = makeLimiter({
  name: "data-delete",
  windowMs: hours(envInt("RATE_LIMIT_DATA_DELETE_WINDOW_HOURS", 1)),
  max: envInt("RATE_LIMIT_DATA_DELETE_MAX", 20),
  message: "Too many data deletion requests. Please try again later.",
});

const authLoginIpLimiter = makeLimiter({
  name: "auth-login-ip",
  windowMs: minutes(envInt("RATE_LIMIT_AUTH_LOGIN_WINDOW_MINUTES", 15)),
  max: envInt("RATE_LIMIT_AUTH_LOGIN_MAX", 30),
  message: "Too many login attempts. Please try again later.",
  skipSuccessfulRequests: true,
});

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

app.disable("x-powered-by");
app.set("trust proxy", envInt("TRUST_PROXY_HOPS", 1));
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

export { configuredAllowedOrigins } from "./lib/origins";

const allowedOrigins = configuredAllowedOrigins();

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

app.use(generalLimiter);

app.post("/auth/login", authLoginIpLimiter);
app.post(["/auth/signup", "/auth/password-reset", "/auth/setup"], authEmailLimiter);
app.post(["/auth/oauth", "/auth/exchange", "/auth/handoff"], authFlowLimiter);
app.post(
  ["/auth/mfa/verify", "/auth/mfa/challenge-and-verify"],
  authMfaLimiter,
);

app.post("/chat", chatLimiter);
app.post("/word-chat", chatLimiter);
// Own limiter lane plus a tight body cap: the largest legitimate payload is
// one live document read, which the backend truncates at 200k characters
// anyway — 2mb leaves headroom for UTF-8 and JSON escaping while keeping the
// global 50mb ceiling out of reach of this endpoint. This parser runs before
// the global one; body-parser skips a request whose body is already parsed,
// so the smaller limit wins for this path.
app.post(TOOL_RESULT_PATH, toolResultLimiter, express.json({ limit: "2mb", inflate: false }));
app.post("/projects/:projectId/chat", chatLimiter);
// Each A2A SendMessage can start a run, so it has the chat lane's budget;
// reading or cancelling a task (callers poll, since Mike does not stream)
// stays on the general lane. The body is parsed here, before the global
// parser, so the method can be read; body-parser then skips it. Both a body
// that is not JSON and a refusal answer in JSON-RPC, as the endpoint does.
const a2aSendLimiter = makeLimiter({
  windowMs: minutes(envInt("RATE_LIMIT_CHAT_WINDOW_MINUTES", 15)),
  max: envInt("RATE_LIMIT_CHAT_MAX", 30),
  skip: (req) => (req.body as { method?: unknown } | undefined)?.method !== "SendMessage",
  handler: (req, res) => {
    res.status(429).json({
      jsonrpc: "2.0",
      id: jsonRpcId(req.body),
      error: { code: -32000, message: "Too many messages. Please try again later." },
    });
  },
});
function jsonRpcId(body: unknown): string | number | null {
  const id = (body as { id?: unknown } | undefined)?.id;
  return typeof id === "string" || typeof id === "number" ? id : null;
}
app.post(
  "/a2a",
  express.json({ limit: "1mb", inflate: false }),
  (error: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (!error) return next();
    const tooLarge = (error as { type?: unknown }).type === "entity.too.large";
    res.status(tooLarge ? 413 : 400).json({
      jsonrpc: "2.0",
      id: null,
      error: tooLarge
        ? { code: -32600, message: "The request is too large." }
        : { code: -32700, message: "The request body is not valid JSON." },
    });
  },
  a2aSendLimiter,
);
// A remote agent's push for a task Mike handed it: only its secret is read,
// never the body, which is taken as raw bytes so no parser can refuse it.
app.post("/a2a/push/:rowId", express.raw({ type: () => true, limit: "2mb" }));
app.post("/tabular-review/:reviewId/chat", chatLimiter);
app.post("/tabular-review/:reviewId/generate", chatLimiter);
// A playbook review is one large model call (or a tool loop when the playbook
// has supplementary documents), so it shares the chat lane's budget.
app.post("/playbooks/:playbookId/review", chatLimiter);
app.post("/chat/create", chatCreateLimiter);
app.post("/skill-addons/:addonId/import", skillImportLimiter);
app.post(
  ["/playbooks/import", "/playbooks/import/upload-url"],
  playbookImportLimiter,
);
const legacyUploadRemoved = (_req: express.Request, res: express.Response) => {
  res.status(410).json({
    code: "upload_session_required",
    detail: "This upload endpoint has been replaced by /upload-sessions.",
  });
};

// Reject the former multipart endpoints before any body parser or route-level
// body-reading middleware can consume file bytes. Browser clients use the
// direct object-storage upload-session protocol instead.
app.post("/single-documents", legacyUploadRemoved);
app.post("/library/:kind/documents", legacyUploadRemoved);
app.post("/single-documents/:documentId/versions", legacyUploadRemoved);
app.put(
  "/single-documents/:documentId/versions/:versionId/file",
  legacyUploadRemoved,
);
app.post("/projects/:projectId/documents", legacyUploadRemoved);
app.get("/projects/:projectId/export", exportLimiter);
// Scheduling an async export costs what the synchronous project export above
// costs — a whole-corpus walk, just on a worker — so it shares its budget.
// Deliberately POST-only: the /user/exports/:id poll and its download
// stay on the general limiter, because a client polls every couple of seconds
// while an export builds and a 10/hour budget would lock the user out of an
// export they legitimately scheduled.
app.post("/user/exports", exportLimiter);
app.delete("/user/account", dataDeleteLimiter);
app.delete("/user/chats", dataDeleteLimiter);
app.delete("/user/projects", dataDeleteLimiter);
app.delete("/user/tabular-reviews", dataDeleteLimiter);
app.delete("/user/library", dataDeleteLimiter);
app.delete("/user/playbooks", dataDeleteLimiter);
app.delete("/user/skills", dataDeleteLimiter);
app.delete("/user/data", dataDeleteLimiter);

// Registered ahead of the global JSON parser: the filesystem storage driver's
// signed PUT streams its body straight to disk (see downloads.routes.ts), so
// no body parser may consume it first — a .json upload otherwise would be.
app.put("/download/signed/:token", blobUploadLimiter, blobUploadHandler);

app.use(express.json({ limit: JSON_BODY_LIMIT, inflate: false }));

// Body-aware account throttling complements the per-IP login limiter. The key
// is a one-way digest, so email addresses never enter the limiter store.
app.post("/auth/login", authLoginAccountLimiter);
// One mailbox count for both routes: the same limiter instance on each.
app.post("/auth/password-reset", answersEveryRequestAlike, authMailRecipientLimiter);
app.post("/auth/signup", authMailRecipientLimiter);

app.use("/auth", authRouter);
app.use("/chat", chatRouter);
app.use("/word-chat", wordChatRouter);
app.use("/models", modelsRouter);
app.use("/projects/:projectId/memory", projectMemoryRouter);
app.use("/projects", projectsRouter);
app.use("/orgs", orgsRouter);
app.use("/projects/:projectId/chat", projectChatRouter);
app.use("/single-documents", documentsRouter);
app.use("/library", libraryRouter);
app.use("/tabular-review", tabularRouter);
app.use("/skills", skillsRouter);
app.use("/quick-actions", quickActionsRouter);
app.use("/skill-addons", skillAddonsRouter);
app.use("/user/memory", userMemoryRouter);
app.use("/user", userRouter);
app.use("/download", downloadsRouter);
app.use("/documents", sourceDocumentsRouter);
app.use("/audit", auditRouter);
app.use("/usage", usageRouter);
app.use("/playbooks", playbooksRouter);
app.use("/runs", runsRouter);
// Other agents reach Mike here (A2A); discovery is at the standard path too.
app.get("/.well-known/agent-card.json", sendAgentCard);
app.use("/a2a", a2aRouter);
app.use("/upload-sessions", uploadSessionsRouter);

app.get("/health", (_req, res) => res.json({ ok: true }));

// Deliberate failure for verifying the error pipeline end to end (a real
// thrown error through the real 500 path, so the Sentry event carries the
// request id the caller sees). Opt-in per deployment: it is an unauthenticated
// way to generate events, so leave it off once the DSN is confirmed working.
if (process.env.SENTRY_ENABLE_TEST_ROUTE === "true") {
  app.get("/observability/sentry-test", () => {
    throw Object.assign(new Error("Sentry backend test error (SENTRY_ENABLE_TEST_ROUTE)"), { code: "sentry_test" });
  });
}

// The Ed25519 public key this deployment signs project export manifests with,
// or null when no key is configured. Deliberately open: whoever checks a
// manifest is usually outside the workspace, and they need to get the key from
// the server rather than trust the copy inside the file they were handed.
app.get("/manifest-signing-key", (_req, res) => {
  try {
    res.json(manifestPublicKey());
  } catch (err) {
    console.error("[manifest-signing-key] failed", err);
    res.status(500).json({
      detail: "Manifest signing key is misconfigured",
    });
  }
});

// Terminal error handler. Routers mount routerErrorHandler("[tag]") so a
// failure is attributed to its router in the log; the response is delegated
// back here, so every router answers with the same body. Anything that escapes
// a router lands here too, instead of Express's default handler, which would
// leak the stack trace in a non-production environment. Must stay last: Express
// only reaches an error handler registered after the middleware that failed.
app.use(handleUnhandledError);
