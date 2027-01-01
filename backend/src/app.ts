import "dotenv/config";
import express from "express";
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
import { uploadSessionsRouter } from "./modules/uploads/uploads.routes";
import {
  projectMemoryRouter,
  userMemoryRouter,
} from "./modules/memory/memory.routes";
import { playbooksRouter } from "./modules/playbooks/playbooks.routes";
import { manifestPublicKey } from "./lib/manifestSigning";
import { handleUnhandledError } from "./middleware/internalErrorResponse";
import { localFilesRouter } from "./modules/local-files/localFiles.routes";
import { localFilesEnabled, noteAppChange } from "./modules/local-files/localFiles.service";
import { refuseSharingAndOrganizations } from "./middleware/desktopSurface";
import { isDesktopBackend } from "./lib/desktop";
import { envInt } from "./lib/runtimeConfig";
import { signInUrl } from "./lib/auth/driver";
import { forwardTo } from "./lib/forward";
import { hours, JSON_BODY_LIMIT, makeLimiter, minutes, mountAuthBodyLimits, mountAuthLimits, mountShell } from "./httpShell";

export const app = express();

// The Word tool-result return channel gets its own lane: an edit-heavy turn
// makes one POST per forwarded tool call, and letting those drain the shared
// 18000-request budget (per office NAT egress IP) turns a 429 into a full
// tool-deadline stall per call inside a held SSE stream.
const TOOL_RESULT_PATH = "/word-chat/tool-result";

// Path prefix of the filesystem driver's signed blob PUT, used both to give it
// its own rate-limit lane and to keep it out of the shared one.
const BLOB_UPLOAD_PREFIX = "/download/signed/";

// A flood backstop, not a browsing limit. The count is per network address, a
// page load is about ten requests, and a whole office behind one connection
// shares one budget, so the default allows 20 requests a second on average.
// Expensive and sensitive routes keep their own, much stricter limiters.
const generalLimiter = makeLimiter({
  name: "general",
  windowMs: minutes(envInt("RATE_LIMIT_GENERAL_WINDOW_MINUTES", 15)),
  max: envInt("RATE_LIMIT_GENERAL_MAX", 18000),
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
// on every other deployment, never reaches this process at all. The shared
// general budget is a flood backstop sized for a whole office's browsing, far
// looser than a disk write warrants, so the PUT gets its own lane instead, the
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

export { configuredAllowedOrigins } from "./lib/origins";

mountShell(app);

app.use(generalLimiter);

// Beside a sign-in process (lib/auth/driver.ts, signInUrl) this one signs
// nobody in: /auth goes there as it came, before any limiter or parser here
// has read it. Its limits are that process's to keep.
const signIn = signInUrl();
if (signIn) app.use("/auth", forwardTo(signIn));
else mountAuthLimits(app);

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

// The desktop app's backend has no sharing and no organizations: a request
// for either is a route that is not there (middleware/desktopSurface.ts).
const desktop = isDesktopBackend();
if (desktop) app.use(refuseSharingAndOrganizations);

if (!signIn) {
  mountAuthBodyLimits(app);
  app.use("/auth", authRouter);
}
// The desktop app keeps documents in folders on this computer. Whatever a
// request changes in the app (a rename, a move, a new folder) is then done to
// the files, so say when one that could have changed something has finished.
// Ahead of every router that changes documents, projects among them: a
// router that answers a request passes it no further.
const localFiles = desktop && localFilesEnabled();
if (localFiles) {
  app.use((req, res, next) => {
    if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS") {
      res.once("finish", noteAppChange);
    }
    next();
  });
}
app.use("/chat", chatRouter);
app.use("/word-chat", wordChatRouter);
app.use("/models", modelsRouter);
app.use("/projects/:projectId/memory", projectMemoryRouter);
app.use("/projects", projectsRouter);
if (!desktop) app.use("/orgs", orgsRouter);
if (localFiles) app.use("/local-files", localFilesRouter);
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
