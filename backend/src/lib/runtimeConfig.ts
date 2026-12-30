import { accessSync, constants, statSync } from "node:fs";
import {
  GATE_SECRET_MIN_LENGTH,
  apiRunsWithoutWorkers,
  dbAccessMode,
  type DbAccessMode,
} from "./dbAccessMode";
import { PRIVILEGED_DATABASE_SECRETS, SECRET_GRANTS, SIGN_IN_HELD, SIGN_IN_LOGINS } from "./roleSecrets";
import {
  DOWNLOAD_SIGNING_SECRET_PLACEHOLDER,
  signingSecretProblem,
} from "./signingSecret";
import path from "node:path";
import { authConfigurationErrors, needsSupabaseProject } from "./auth/driver";
import { connectionUrl, databaseConfigurationErrors, databaseDriver } from "./db/driver";
import { extractionIsolated, extractionLauncher, extractionUserId } from "./extraction/limits";
import { parserHelperProblem } from "./extraction/parserUser";
import { s3BrowserEndpoint, s3Setting, storageDriver } from "./storageSettings";

function required(env: NodeJS.ProcessEnv, names: readonly string[]): string {
  for (const name of names) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  return "";
}

export function envInt(
  name: string,
  fallback: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * How many proxies stand between the API and whoever calls it: TRUST_PROXY_HOPS,
 * 1 when it is not set. Express takes the caller's address from that far back
 * in X-Forwarded-For, and everything limited by network goes by it. An explicit
 * 0 is a count too: nothing in front, so the header is only what a caller
 * claims. envInt would make it 1, and believe them.
 */
export function trustProxyHops(env: NodeJS.ProcessEnv = process.env): number {
  if (/^0+$/.test(env.TRUST_PROXY_HOPS?.trim() ?? "")) return 0;
  return envInt("TRUST_PROXY_HOPS", 1, env);
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(Math.max(value, minimum), maximum);
}

// The hourly session ceiling is passed straight into a PostgreSQL integer
// argument, so an oversized override would turn every session create into a
// numeric-overflow failure rather than a looser limit.
const MAX_UPLOAD_SESSIONS_PER_HOUR = 1_000_000;

export function uploadSessionRateLimitConfiguration(
  env: NodeJS.ProcessEnv = process.env,
) {
  return {
    mutationWindowMinutes: envInt(
      "RATE_LIMIT_UPLOAD_SESSION_MUTATION_WINDOW_MINUTES",
      15,
      env,
    ),
    mutationMax: envInt("RATE_LIMIT_UPLOAD_SESSION_MUTATION_MAX", 300, env),
    pollingWindowMinutes: envInt(
      "RATE_LIMIT_UPLOAD_SESSION_POLL_WINDOW_MINUTES",
      15,
      env,
    ),
    pollingMax: envInt("RATE_LIMIT_UPLOAD_SESSION_POLL_MAX", 3_000, env),
    sessionCreationMaxPerHour: clamp(
      envInt("RATE_LIMIT_UPLOAD_SESSION_CREATE_MAX_PER_HOUR", 50, env),
      1,
      MAX_UPLOAD_SESSIONS_PER_HOUR,
    ),
  };
}

export function uploadProcessingConfiguration(
  env: NodeJS.ProcessEnv = process.env,
) {
  const concurrency = Math.min(
    envInt("UPLOAD_PROCESSING_CONCURRENCY", 8, env),
    64,
  );
  return {
    concurrency,
    maxRunningPerUser: Math.min(
      envInt("UPLOAD_PROCESSING_MAX_RUNNING_PER_USER", 2, env),
      concurrency,
    ),
  };
}

/**
 * Hard deadline for one LibreOffice conversion. A wedged `soffice` child would
 * otherwise hold its worker slot for the life of the process.
 */
export function uploadConversionTimeoutMs(
  env: NodeJS.ProcessEnv = process.env,
): number {
  return clamp(
    envInt("UPLOAD_CONVERT_TIMEOUT_MS", 120_000, env),
    10_000,
    600_000,
  );
}

/**
 * Wall-clock budget for one upload job. Past this point the worker stops
 * renewing its lease so another worker can steal and retry the job.
 */
export function uploadJobWallClockMs(
  env: NodeJS.ProcessEnv = process.env,
): number {
  return clamp(
    envInt("UPLOAD_JOB_WALL_CLOCK_MS", 15 * 60_000, env),
    60_000,
    60 * 60_000,
  );
}

/**
 * Deadlines for one server-owned SSE run (chat, project chat, Word chat,
 * tabular generation). `idleMs` aborts a run that has produced no output for
 * that long (a hung provider or tool). Model progress and data frames re-arm
 * it, but transport keep-alives do not. `maxMs` is a wall-clock
 * backstop for a run that never stops emitting.
 */
export function streamRunDeadlines(env: NodeJS.ProcessEnv = process.env): {
  idleMs: number;
  maxMs: number;
} {
  return {
    idleMs: clamp(
      envInt("STREAM_IDLE_TIMEOUT_MS", 5 * 60_000, env),
      30_000,
      60 * 60_000,
    ),
    maxMs: clamp(
      envInt("STREAM_MAX_LIFETIME_MS", 4 * 60 * 60_000, env),
      60_000,
      24 * 60 * 60_000,
    ),
  };
}

/**
 * Silence limits applied to each raw provider response by providerDeadlines.
 * `firstChunkMs` includes waiting for headers and the first output of a step.
 * `chunkMs` bounds gaps after text, reasoning, tool input or a tool call.
 * Provider clocks end with the provider step, excluding local tool execution;
 * `streamRunDeadlines` stays as the run-level backstop.
 */
export function streamChunkTimeouts(env: NodeJS.ProcessEnv = process.env): {
  firstChunkMs: number;
  chunkMs: number;
} {
  return {
    firstChunkMs: clamp(
      envInt("STREAM_FIRST_CHUNK_TIMEOUT_MS", 2 * 60_000, env),
      10_000,
      30 * 60_000,
    ),
    chunkMs: clamp(
      envInt("STREAM_CHUNK_TIMEOUT_MS", 60_000, env),
      5_000,
      30 * 60_000,
    ),
  };
}

const PROVIDER_DATA_RETENTION_VALUES = ["deny", "allow"] as const;

/**
 * LLM_PROVIDER_DATA_RETENTION. "deny" (the default) asks every model provider
 * that takes a per-request setting not to keep or train on prompts; "allow"
 * sends none of those settings. Anything but "allow" denies, so a typo can
 * only err on the private side (and validateRuntimeConfiguration rejects it).
 */
export function providerDataRetentionAllowed(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.LLM_PROVIDER_DATA_RETENTION?.trim().toLowerCase() === "allow";
}

function parsedUrl(value: string, name: string, errors: string[]): URL | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      errors.push(`${name} must use http or https`);
      return null;
    }
    return url;
  } catch {
    errors.push(`${name} must be an absolute URL`);
    return null;
  }
}

function requireHttps(url: URL | null, name: string, errors: string[]) {
  if (url && url.protocol !== "https:") {
    errors.push(`${name} must use https in production`);
  }
}

export function supabaseSessionConfiguration(
  env: NodeJS.ProcessEnv = process.env,
) {
  return {
    url: required(env, ["SUPABASE_URL"]),
    key: required(env, ["SUPABASE_PUBLISHABLE_KEY", "SUPABASE_ANON_KEY"]),
  };
}

export function configuredApiPublicUrl(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return required(env, ["API_PUBLIC_URL"]).replace(/\/+$/, "");
}

export function authHandoffEncryptionSecret(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const secret = env.AUTH_HANDOFF_ENCRYPTION_SECRET?.trim() ?? "";
  if (secret.length < 32) {
    throw new Error(
      "AUTH_HANDOFF_ENCRYPTION_SECRET must contain at least 32 characters",
    );
  }
  return secret;
}

/** What the built-in sign-in hashes sessions and mailed links with (lib/auth/builtin/betterAuth.ts). */
export function authSessionSecret(env: NodeJS.ProcessEnv = process.env): string {
  const secret = env.AUTH_SESSION_SECRET?.trim() ?? "";
  if (secret.length < 32) {
    throw new Error("AUTH_SESSION_SECRET must contain at least 32 characters");
  }
  return secret;
}

/**
 * How long a session of the built-in sign-in lasts at most, however much it is
 * used: after this the person logs in again. Without it a token somebody copied
 * would work for as long as they kept using it. Startup refuses a value that is
 * not a number of days; here it only falls back.
 */
export const AUTH_SESSION_MAX_DAYS_DEFAULT = 30;
export function authSessionMaxMs(env: NodeJS.ProcessEnv = process.env): number {
  const days = env.AUTH_SESSION_MAX_DAYS?.trim() ?? "";
  return (/^[1-9]\d{0,3}$/.test(days) ? Number(days) : AUTH_SESSION_MAX_DAYS_DEFAULT) * 24 * 60 * 60 * 1000;
}

/** The built-in sign-in's login for sessions, passwords and authenticators (lib/auth/builtin/betterAuth.ts). */
export function authDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  return connectionUrl("MIKE_AUTH_DATABASE_URL", env.MIKE_AUTH_DATABASE_URL, "mike_auth", "AUTH_DRIVER=builtin");
}

/** Its login for finding and deleting an account, which jobs do too (lib/auth/builtin/admin.ts). */
export function accountsDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  return connectionUrl("MIKE_ACCOUNTS_DATABASE_URL", env.MIKE_ACCOUNTS_DATABASE_URL, "mike_accounts", "AUTH_DRIVER=builtin");
}

/**
 * The built-in sign-in's Google client (lib/auth/builtin), or null without one.
 * Supabase Auth has its own.
 */
export function googleSignIn(env: NodeJS.ProcessEnv = process.env): { clientId: string; clientSecret: string } | null {
  const clientId = env.GOOGLE_SIGN_IN_OAUTH_CLIENT_ID?.trim() ?? "";
  const clientSecret = env.GOOGLE_SIGN_IN_OAUTH_CLIENT_SECRET?.trim() ?? "";
  if (!clientId && !clientSecret) return null;
  if (!clientId) throw new Error("GOOGLE_SIGN_IN_OAUTH_CLIENT_ID is required with GOOGLE_SIGN_IN_OAUTH_CLIENT_SECRET");
  if (!clientSecret) throw new Error("GOOGLE_SIGN_IN_OAUTH_CLIENT_SECRET is required with GOOGLE_SIGN_IN_OAUTH_CLIENT_ID");
  return { clientId, clientSecret };
}

/** The address, as browsers reach it, under which the built-in sign-in takes them back from Google and company logins. */
export const providerBaseUrl = (env: NodeJS.ProcessEnv = process.env) =>
  `${env.API_PUBLIC_URL?.trim().replace(/\/+$/, "") || "http://localhost:3000/api"}/auth`;

/** Whether the operator has closed the built-in sign-in to people without an account. A company login still lets its own in. */
export const signUpClosed = (env: NodeJS.ProcessEnv = process.env) => env.AUTH_SIGNUP_DISABLED?.trim().toLowerCase() === "true";

/** What `read` says is wrong with a setting; nothing when it is fine. */
function problemWith(read: () => unknown): string[] {
  try {
    read();
    return [];
  } catch (error) {
    return [(error as Error).message];
  }
}

const LOOPBACK_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i;

/**
 * Why browsers on the deployment's public origin cannot PUT to the storage
 * URLs this backend signs, or [] when nothing is visibly wrong. Uploads go
 * straight from the browser to `S3_PUBLIC_ENDPOINT_URL` (falling back to
 * `S3_ENDPOINT_URL`, and to either's older R2_* name), so a value only this
 * server can reach fails every
 * upload with a bare "Failed to fetch" and nothing at boot says why
 * (MIKE-FRONTEND-28, 3D, 2Z). A warning, not a boot failure: a reverse
 * proxy may legitimately make an unusual value work.
 *
 * Checked only when FRONTEND_URL is a real host; a loopback front end
 * (local development) has no such problem.
 */
export function storagePublicEndpointWarnings(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const frontendRaw = env.FRONTEND_URL?.trim();
  // Other drivers do not send browsers to the S3 endpoint. Compose sets one
  // whichever driver is chosen.
  if (storageDriver(env) !== "s3") return [];
  const browserEndpoint = s3BrowserEndpoint(env);
  if (!frontendRaw || !browserEndpoint) return [];
  let frontend: URL;
  let endpoint: URL;
  try {
    frontend = new URL(frontendRaw);
    endpoint = new URL(browserEndpoint.value);
  } catch {
    return [];
  }
  if (LOOPBACK_HOST.test(frontend.hostname)) return [];
  const { name } = browserEndpoint;
  if (LOOPBACK_HOST.test(endpoint.hostname)) {
    return [
      `${name} points at loopback while FRONTEND_URL does not: browsers will try to upload to their own machine. Set S3_PUBLIC_ENDPOINT_URL to the storage URL browsers can reach (docs/deployment.md).`,
    ];
  }
  // A bare single-label host (`storage`, `minio`) is a container/service
  // name that resolves only inside the server's network.
  if (!endpoint.hostname.includes(".") && !endpoint.hostname.startsWith("[")) {
    return [
      `${name} is an internal service name that browsers cannot resolve. Set S3_PUBLIC_ENDPOINT_URL to the storage URL browsers can reach (docs/deployment.md).`,
    ];
  }
  if (frontend.protocol === "https:" && endpoint.protocol === "http:") {
    return [
      `${name} uses http under an https FRONTEND_URL: browsers block the upload as mixed content. Serve storage over https (docs/deployment.md).`,
    ];
  }
  return [];
}

// RustFS's published root secret, which docker-compose.yml falls back to when
// STORAGE_SECRET_KEY is unset.
const RUSTFS_DEFAULT_SECRET = "rustfsadmin";

/**
 * Why the object store must not be served with these credentials, or null.
 * Browsers reach `S3_PUBLIC_ENDPOINT_URL` (falling back to `S3_ENDPOINT_URL`)
 * directly, so anywhere but loopback that S3 API is reachable by others, and
 * RustFS's default secret would let anyone sign requests as its root user.
 */
function defaultStorageCredentialError(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const secret = s3Setting("secretAccessKey", env);
  if (secret?.value !== RUSTFS_DEFAULT_SECRET) return null;
  const endpoint = s3BrowserEndpoint(env);
  if (!endpoint) return null;
  try {
    if (LOOPBACK_HOST.test(new URL(endpoint.value).hostname)) return null;
  } catch {
    // An unparsable endpoint is not known to be loopback.
  }
  return `${secret.name} is RustFS's published default while the storage endpoint browsers use is not loopback, so anyone who can reach it could read and replace every stored file. Set STORAGE_ACCESS_KEY and STORAGE_SECRET_KEY in the compose-root .env (npm run setup:secrets), or your object store's own keys (docs/deployment.md).`;
}

/**
 * Why the isolated document parser cannot be launched, or [] when it can. On
 * Linux it runs through prlimit; an image without util-linux otherwise boots
 * cleanly and then fails every extraction and DOCX upload with a bare ENOENT
 * (MIKE-BACKEND-EC, EE). A warning, not a boot failure: a deployment that
 * never processes documents still works.
 */
export function extractionLauncherWarnings(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  backendUserId: number | null = process.getuid?.() ?? null,
  helperProblem: (helper: string, uid: number) => string | null = parserHelperProblem,
): string[] {
  const warnings: string[] = [];
  const launcher = extractionIsolated(env) ? extractionLauncher(platform) : null;
  if (launcher && !onPath(launcher, env.PATH)) {
    warnings.push(
      `${launcher} was not found on PATH: text extraction and DOCX uploads will fail. Install util-linux (the official backend image includes it; docs/deployment.md). Extraction recovers without a restart once it is on PATH.`,
    );
  }
  if (!extractionIsolated(env) || platform === "win32") return warnings;
  const parserUser = extractionUserId(env);
  const helper = env.MIKE_PARSER_HELPER?.trim();
  if (helper && backendUserId === 0) {
    warnings.push("The backend runs as root, so a bug that allows code execution in it controls the container. The official image runs it as mike-backend (10002); remove the user override (for example `user: root` in Compose).");
  }
  if (env.EXTRACTION_USER_ID?.trim() && parserUser === null) {
    warnings.push("EXTRACTION_USER_ID must be the numeric id of a user other than root; the document parser runs as the backend's own user.");
  } else if (parserUser !== null && backendUserId === parserUser) {
    warnings.push(`The backend runs as the parser user (EXTRACTION_USER_ID=${parserUser}), so the document parser and LibreOffice share its user and a file that exploits a parser bug could read the backend's secrets. Run the backend as a user of its own (the official image runs it as mike-backend).`);
  } else if (parserUser !== null && backendUserId !== 0 && !helper) {
    warnings.push(`EXTRACTION_USER_ID is set, but this backend is neither root nor has the backend image's helper (MIKE_PARSER_HELPER), so it cannot start the document parser or LibreOffice as user ${parserUser}: text extraction, DOCX uploads and Office conversion will fail. Use the official image, run the backend as root, or unset EXTRACTION_USER_ID.`);
  } else if (parserUser !== null && backendUserId !== 0 && helper) {
    const problem = helperProblem(helper, parserUser);
    if (problem) {
      warnings.push(`The backend cannot start the document parser or LibreOffice as user ${parserUser}, so text extraction, DOCX uploads and Office conversion will fail: ${problem} See "The parser's own user" in docs/deployment.md for what the container runtime must allow.`);
    }
  } else if (parserUser === null && backendUserId === 0) {
    warnings.push("The document parser runs as root, like the backend, so a file that exploits a parser bug could read the backend's secrets. Set EXTRACTION_USER_ID to an unprivileged user's id (the official image sets it; docs/deployment.md).");
  }
  if (env.SOFFICE_JAIL_DIR?.trim() && platform === "linux" && !helper && (backendUserId !== 0 || parserUser === null)) {
    warnings.push("SOFFICE_JAIL_DIR is set, but LibreOffice is only confined to it by a backend running as root with EXTRACTION_USER_ID set: it runs in the backend's own filesystem and can read any file its user can (docs/deployment.md).");
  }
  return warnings;
}

// Resolved the way spawn() will (no shell); empty entries are skipped rather
// than read as the working directory.
function onPath(name: string, pathValue = ""): boolean {
  return pathValue.split(path.delimiter).some((dir) => {
    if (!dir) return false;
    try {
      const file = path.join(dir, name);
      accessSync(file, constants.X_OK);
      return statSync(file).isFile();
    } catch {
      return false;
    }
  });
}

/**
 * The first of the URLs users reach this deployment by that is not a
 * loopback address, or null while it serves only the machine it runs on. An
 * unparsable value is not known to be loopback.
 */
function nonLoopbackPublicUrl(env: NodeJS.ProcessEnv): string | null {
  for (const name of ["FRONTEND_URL", "API_PUBLIC_URL"] as const) {
    const raw = env[name]?.trim();
    if (!raw) continue;
    try {
      if (LOOPBACK_HOST.test(new URL(raw).hostname)) continue;
    } catch {
      // Fall through: not known to be loopback.
    }
    return name;
  }
  return null;
}

// Every Supabase demo key is a JWT with `iss: "supabase-demo"`, signed with
// the demo secret published in Supabase's own docs.
function isSupabaseDemoKey(value: string | undefined): boolean {
  const payload = value?.trim().split(".")[1];
  if (!payload) return false;
  try {
    return (
      JSON.parse(Buffer.from(payload, "base64url").toString("utf8"))?.iss ===
      "supabase-demo"
    );
  } catch {
    return false;
  }
}

// Why validateRuntimeConfiguration rejected a setting, as a fixed code read
// from its own message. Error reports carry the code beside the field name,
// because the message itself (and the value, and its length) never leaves
// the process: without it a placeholder, a short value and a missing one
// looked the same from outside (MIKE-BACKEND-5M).
const CONFIGURATION_REASONS: ReadonlyArray<readonly [RegExp, string]> = [
  [/ is still set to the \.env\.example placeholder/, "placeholder"],
  [/ must contain at least \d+ characters/, "too_short"],
  [/ is required/, "missing"],
  [/ must not be set for the API/, "privileged_secret_present"],
  [/ is a published Supabase demo key/, "demo_key"],
  [/ must use https in production/, "not_https"],
  [/ must be an absolute URL| must use http or https| must be a URL such as/, "malformed"],
];

function configurationReason(issue: string): string {
  return (
    CONFIGURATION_REASONS.find(([pattern]) => pattern.test(issue))?.[1] ??
    "invalid"
  );
}

/** The error a boot report understands (processLifecycle.ts), for one or more `issues`. */
export function configurationError(title: string, issues: readonly string[], hint = ""): Error {
  // The first issue listed for a field is the one its reason describes.
  const configurationReasons: Record<string, string> = {};
  for (const issue of issues) {
    const field = issue.match(/^[A-Z_]+/)?.[0];
    if (field) configurationReasons[field] ??= configurationReason(issue);
  }
  return Object.assign(new Error(`${title}:\n- ${issues.join("\n- ")}${hint}`), {
    code: "configuration_invalid",
    // Field names only: never configuration values or validation prose.
    configurationFields: Object.keys(configurationReasons),
    // A fixed code per field (CONFIGURATION_REASONS), for the same reason.
    configurationReasons,
  });
}

/** Without the check authDriver() makes: a bad value is already among the errors. */
const usesBuiltinAuth = (env: NodeJS.ProcessEnv) => env.AUTH_DRIVER?.trim().toLowerCase() === "builtin";

/**
 * Fail before a worker process claims anything. Jobs find and delete accounts,
 * through Supabase Auth unless AUTH_DRIVER says otherwise, and one that could
 * not would use up its attempts. The key is a secret, so assertRoleSecrets
 * (roleSecrets.ts) asks for it.
 */
export function validateWorkerConfiguration(
  env: NodeJS.ProcessEnv = process.env,
): void {
  const errors = authConfigurationErrors(env);
  if (usesBuiltinAuth(env)) errors.push(...problemWith(() => accountsDatabaseUrl(env)));
  const url = required(env, ["SUPABASE_URL"]);
  if (url) parsedUrl(url, "SUPABASE_URL", errors);
  else if (needsSupabaseProject(env)) errors.push("SUPABASE_URL is required");
  if (errors.length > 0) {
    throw configurationError("The worker's configuration is invalid", errors);
  }
}

/**
 * Fail before the HTTP listener starts when the authentication boundary is not
 * usable. This deliberately lives outside app.ts so unit tests can import the
 * Express app without supplying production credentials.
 */
export function validateRuntimeConfiguration(
  env: NodeJS.ProcessEnv = process.env,
  // Variables the process was started with that role scoping has already
  // removed from `env` (scopeRoleSecrets.ts). They were still handed to the
  // process, so the split deployment's refusal counts them as present.
  startedWith: readonly string[] = [],
): void {
  const errors = authConfigurationErrors(env);
  const session = supabaseSessionConfiguration(env);
  const builtinAuth = usesBuiltinAuth(env);

  let accessMode: DbAccessMode = "service";
  try {
    accessMode = dbAccessMode(env);
  } catch (error) {
    errors.push((error as Error).message);
  }
  if (accessMode === "service") {
    // SIGN_IN_URL is not read in this mode (lib/auth/driver.ts, signInUrl):
    // this API signs people in itself, and index.ts says so once at startup.
    if (needsSupabaseProject(env)) {
      if (!session.url) errors.push("SUPABASE_URL is required");
      if (!session.key && !builtinAuth) {
        errors.push("SUPABASE_PUBLISHABLE_KEY (or SUPABASE_ANON_KEY) is required");
      }
      if (!env.SUPABASE_SECRET_KEY?.trim()) {
        errors.push("SUPABASE_SECRET_KEY is required");
      }
    }
  } else {
    // Acting as the signed-in user. The database is given each request's own
    // token and decides by it: through the Supabase Data API, or, on the
    // direct driver, on a login that holds nothing itself.
    let direct = false;
    const signInElsewhere = Boolean(env.SIGN_IN_URL?.trim());
    try {
      direct = databaseDriver(env) === "postgres";
    } catch {
      // An unusable DB_DRIVER is reported by the database's own check.
    }
    if (direct && !env.MIKE_USER_DATABASE_URL?.trim()) {
      // What is wrong with one that is set is the database settings' to say.
      errors.push(
        "MIKE_USER_DATABASE_URL is required when DB_ACCESS_MODE=user with the direct database driver: the login requests act on (mike_user, which backend/scripts/plain-postgres-prelude.sql creates)",
      );
    }
    if (!direct || !builtinAuth) {
      // Supabase Auth verifies the token, with the publishable key.
      if (!session.url) errors.push("SUPABASE_URL is required");
      if (!session.key) {
        errors.push("SUPABASE_PUBLISHABLE_KEY (or SUPABASE_ANON_KEY) is required");
      }
    }
    if (!direct && (env.SUPABASE_GATE_SECRET?.trim() ?? "").length < GATE_SECRET_MIN_LENGTH) {
      errors.push(
        `SUPABASE_GATE_SECRET is required when DB_ACCESS_MODE=user and must contain at least ${GATE_SECRET_MIN_LENGTH} characters`,
      );
    }
    // It is sent to the database with every request, where its hash is
    // kept: a value that also signs or encrypts something else would be
    // one secret in two places with different exposure.
    const gate = env.SUPABASE_GATE_SECRET?.trim() ?? "";
    const shared = direct || gate.length < GATE_SECRET_MIN_LENGTH
      ? []
      : Object.keys(SECRET_GRANTS).filter((name) => name !== "SUPABASE_GATE_SECRET" && env[name]?.trim() === gate);
    if (shared.length > 0) {
      errors.push(`SUPABASE_GATE_SECRET must be a secret of its own, distinct from ${shared.join(", ")}`);
    }
    if (env.DB_JOBS_ENABLED === "false") {
      // With the job queue off, background work (file cleanup, text
      // extraction, account deletion) runs inline in the request. As the
      // signed-in user it is refused by design: those steps touch rows and
      // files no user may write.
      errors.push(
        "DB_JOBS_ENABLED must not be false when DB_ACCESS_MODE=user: background work has to run in a worker, which holds the secret key",
      );
    }
    if (signInElsewhere) {
      // Sign-in runs as a process of its own (src/signIn.ts), and this one
      // is told whose request it has by the database. That is only so where
      // the database can be asked, as the user, by a process that does
      // nothing else on anybody's behalf.
      parsedUrl(env.SIGN_IN_URL?.trim() ?? "", "SIGN_IN_URL", errors);
      if (!builtinAuth || !direct || !apiRunsWithoutWorkers(env)) {
        errors.push(
          "SIGN_IN_URL needs AUTH_DRIVER=builtin, the direct database driver and WORKERS_MODE=none: it is for an API that acts as its users beside a sign-in process and a worker (docs/deployment.md, \"Sign-in as its own process\")",
        );
      }
      // What begins a session, or reaches the accounts, is that process's
      // alone: here it would undo what running it apart is for.
      for (const name of SIGN_IN_HELD) {
        if (env[name]?.trim() || startedWith.includes(name)) {
          errors.push(`${name} must not be set for the API when SIGN_IN_URL is set; give it only to the sign-in process`);
        }
      }
    }
    if (apiRunsWithoutWorkers(env)) {
      // The split deployment: workers run elsewhere, so nothing in this
      // process needs a credential that bypasses row-level security. Its
      // presence is the exposure the split exists to remove, so it is a
      // refusal to start rather than a warning.
      for (const name of PRIVILEGED_DATABASE_SECRETS) {
        // The built-in sign-in is this process's own work, and its two logins
        // reach accounts, not Mike's rows (docs/plain-postgres.md says what
        // that leaves open).
        if (builtinAuth && !signInElsewhere && SIGN_IN_LOGINS.includes(name)) continue;
        if (env[name]?.trim() || startedWith.includes(name)) {
          errors.push(
            `${name} must not be set for the API when DB_ACCESS_MODE=user and WORKERS_MODE=none; give it only to the worker`,
          );
        }
      }
    } else if (direct) {
      if (!env.MIKE_DATABASE_URL?.trim()) {
        errors.push(
          "MIKE_DATABASE_URL is required while this process also runs workers (set WORKERS_MODE=none and run a separate worker to remove it)",
        );
      }
      // The workers in this process administer accounts through Supabase Auth
      // (deleting one, finding whose memory a job is for), whichever way the
      // data is reached.
      if (needsSupabaseProject(env) && !env.SUPABASE_SECRET_KEY?.trim()) {
        errors.push(
          "SUPABASE_SECRET_KEY is required while this process also runs workers (set WORKERS_MODE=none and run a separate worker to remove it)",
        );
      }
    } else if (!env.SUPABASE_SECRET_KEY?.trim()) {
      // Workers share this process and still use the secret key.
      errors.push(
        "SUPABASE_SECRET_KEY is required while this process also runs workers (set WORKERS_MODE=none and run a separate worker to remove it)"
      );
    }
  }

  if (session.url) parsedUrl(session.url, "SUPABASE_URL", errors);

  // The .env.example templates contain placeholder values that satisfy a
  // non-emptiness check. A deployment that copies the template verbatim then
  // runs with publicly known secrets: DOWNLOAD_SIGNING_SECRET signs download
  // and blob capability tokens, and USER_API_KEYS_ENCRYPTION_SECRET derives
  // the AES-256-GCM key that protects user-supplied provider API keys at
  // rest. Reject the exact placeholders and anything too short to be a real
  // secret. Production also requires a value before serving requests, and the
  // built-in sign-in requires its own always: AUTH_SESSION_SECRET hashes
  // sessions, and authenticator secrets are encrypted like the API keys.
  const secretChecks: Array<[string, string]> = [
    ["DOWNLOAD_SIGNING_SECRET", DOWNLOAD_SIGNING_SECRET_PLACEHOLDER],
    ["USER_API_KEYS_ENCRYPTION_SECRET", "your-long-random-secret"],
    // Beside a sign-in process the API seals no session and holds no secret for it.
    ...(builtinAuth && !(accessMode === "user" && env.SIGN_IN_URL?.trim())
      ? [["AUTH_SESSION_SECRET", "replace-with-a-random-32-byte-hex-string"] as [string, string]]
      : []),
  ];
  for (const [name, placeholder] of secretChecks) {
    const rawValue = env[name];
    if (!rawValue) {
      // With a storage broker the broker signs download links, and the API
      // must not hold the secret (lib/roleSecrets.ts, BROKER_HELD).
      const heldByBroker =
        name === "DOWNLOAD_SIGNING_SECRET" && Boolean(env.STORAGE_BROKER_URL?.trim());
      if (builtinAuth && name !== "DOWNLOAD_SIGNING_SECRET") {
        errors.push(
          `${name} is required when AUTH_DRIVER=builtin; generate a unique value (openssl rand -hex 32)`,
        );
      } else if (env.NODE_ENV === "production" && !heldByBroker) {
        errors.push(
          `${name} is required in production; generate a unique value (openssl rand -hex 32)`,
        );
      }
      continue;
    }
    const value = rawValue.trim();
    const problem = signingSecretProblem(name, rawValue, placeholder);
    if (problem) {
      errors.push(problem);
    } else if (name === "AUTH_SESSION_SECRET" && new Set(value).size < 8) {
      // Whoever guesses this one can sign in as anyone.
      errors.push(`${name} must be random; generate a unique value (openssl rand -hex 32)`);
    } else if (name === "AUTH_SESSION_SECRET" && secretChecks.some(([other]) => other !== name && env[other]?.trim() === value)) {
      // The worker holds the others, and has no business signing sessions.
      errors.push(`${name} must be a value of its own; generate one (openssl rand -hex 32)`);
    }
  }

  // Guessing passwords is limited by network here, and by Supabase otherwise.
  // Counting one proxy too many lets a caller name any network it likes, so
  // there is no default to fall back on.
  if (builtinAuth) {
    const hops = env.TRUST_PROXY_HOPS?.trim() ?? "";
    if (!hops) {
      errors.push(
        'TRUST_PROXY_HOPS is required when AUTH_DRIVER=builtin: the number of proxies in front of the backend, the web app included, 0 for none. The web app and the Word add-in\'s server need AUTH_DRIVER=builtin as well (docs/plain-postgres.md, "Lockouts")',
      );
    } else if (!/^\d{1,2}$/.test(hops)) {
      errors.push(
        "TRUST_PROXY_HOPS must be the number of proxies in front of the backend, 0 for none",
      );
    }
  }

  const sessionDays = env.AUTH_SESSION_MAX_DAYS?.trim() ?? "";
  if (builtinAuth && sessionDays && !/^[1-9]\d{0,3}$/.test(sessionDays)) {
    errors.push(
      `AUTH_SESSION_MAX_DAYS must be a number of days from 1 to 9999: how long a session lasts at most. Empty, ${AUTH_SESSION_MAX_DAYS_DEFAULT}`,
    );
  }

  if (env.AUTH_HANDOFF_ENCRYPTION_SECRET?.trim()) {
    if (env.AUTH_HANDOFF_ENCRYPTION_SECRET.trim().length < 32) {
      errors.push(
        "AUTH_HANDOFF_ENCRYPTION_SECRET must contain at least 32 characters",
      );
    }
  } else if (env.WORD_ADDIN_URL?.trim() && (!builtinAuth || env.GOOGLE_SIGN_IN_OAUTH_CLIENT_ID?.trim())) {
    errors.push(
      "AUTH_HANDOFF_ENCRYPTION_SECRET is required when WORD_ADDIN_URL is set",
    );
  }

  // `supabase start` ships anon/service_role JWTs signed with Supabase's
  // published demo secret (docker-compose.yml did too). A Supabase that
  // accepts them accepts a service_role token anyone can mint, which bypasses
  // row-level security on every document. They are tolerated only for a
  // development stack that serves its own machine: production, or a public
  // URL anywhere else, means others can reach the gateway as well.
  const publicUrl = nonLoopbackPublicUrl(env);
  if (env.NODE_ENV === "production" || publicUrl) {
    const supabaseKeyNames = [
      "SUPABASE_SECRET_KEY",
      env.SUPABASE_PUBLISHABLE_KEY?.trim()
        ? "SUPABASE_PUBLISHABLE_KEY"
        : "SUPABASE_ANON_KEY",
    ];
    for (const name of supabaseKeyNames) {
      if (!isSupabaseDemoKey(env[name])) continue;
      errors.push(
        env.NODE_ENV === "production"
          ? `${name} is a published Supabase demo key; use your Supabase project's own keys in production (for a local run, set NODE_ENV=development; docs/deployment.md)`
          : `${name} is a published Supabase demo key, and ${publicUrl} is not a loopback address, so anyone who can reach the Supabase gateway could sign a service_role token. For the bundled Compose Supabase, run npm run setup:secrets; otherwise use your Supabase project's own keys (docs/deployment.md)`,
      );
    }
  }

  const retention = env.LLM_PROVIDER_DATA_RETENTION?.trim().toLowerCase();
  if (
    retention &&
    !(PROVIDER_DATA_RETENTION_VALUES as readonly string[]).includes(retention)
  ) {
    errors.push(
      'LLM_PROVIDER_DATA_RETENTION must be "deny" (the default) or "allow"',
    );
  }

  errors.push(...databaseConfigurationErrors(env));
  // Beside a sign-in process (SIGN_IN_URL) the sign-in's logins and its
  // providers' settings are that process's, and checked there.
  if (builtinAuth && !(accessMode === "user" && env.SIGN_IN_URL?.trim())) {
    errors.push(...problemWith(() => authDatabaseUrl(env)), ...problemWith(() => accountsDatabaseUrl(env)), ...problemWith(() => googleSignIn(env)));
    const usesProviders = Boolean(env.GOOGLE_SIGN_IN_OAUTH_CLIENT_ID?.trim()) || env.SSO_ENABLED?.trim().toLowerCase() === "true";
    if (usesProviders && env.NODE_ENV !== "production" && !env.API_PUBLIC_URL?.trim()) {
      errors.push("API_PUBLIC_URL is required for Google sign-in and single sign-on: it is where they send browsers back to");
    }
  }

  const storageCredentialError = defaultStorageCredentialError(env);
  if (storageCredentialError) errors.push(storageCredentialError);

  const errorsBeforeProductionChecks = errors.length;
  if (env.NODE_ENV === "production") {
    const frontend = env.FRONTEND_URL?.trim();
    if (!frontend) {
      errors.push("FRONTEND_URL is required in production");
    } else {
      requireHttps(
        parsedUrl(frontend, "FRONTEND_URL", errors),
        "FRONTEND_URL",
        errors,
      );
    }

    const publicApi = configuredApiPublicUrl(env);
    if (!publicApi) {
      errors.push("API_PUBLIC_URL is required in production");
    } else {
      requireHttps(
        parsedUrl(publicApi, "API_PUBLIC_URL", errors),
        "API_PUBLIC_URL",
        errors,
      );
    }

    const wordAddin = env.WORD_ADDIN_URL?.trim();
    if (wordAddin) {
      requireHttps(
        parsedUrl(wordAddin, "WORD_ADDIN_URL", errors),
        "WORD_ADDIN_URL",
        errors,
      );
    }
  }

  if (errors.length > 0) {
    // The backend image sets NODE_ENV=production so that a real deployment
    // can never boot with insecure cookies by omission. Someone who runs that
    // image outside docker compose on their own machine hits these public-URL rules
    // first, so say which switch they are actually looking for.
    const hint =
      errors.length > errorsBeforeProductionChecks
        ? "\n\nNODE_ENV=production requires the public https URLs above " +
          "(FRONTEND_URL, API_PUBLIC_URL, and WORD_ADDIN_URL when set). " +
          "For a local run over http, set NODE_ENV=development instead; " +
          "docker compose does this by default. See docs/deployment.md."
        : "";
    throw configurationError(
      "Backend authentication configuration is invalid",
      errors,
      hint,
    );
  }
}
