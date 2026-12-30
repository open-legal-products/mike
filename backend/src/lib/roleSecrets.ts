// Which backend role may hold which secret.
//
// The API, the background worker, the skill sync and the one-shot deployment
// steps all run from one image, and used to run with one environment. This
// table says which of them reads each secret, and three things act on it:
//
//   1. scripts/run-role.sh starts a role's process without the secrets the
//      role is not granted, so they are not in its environment at all
//      (docker-compose.yml, scripts/vercel-start.sh, the image's CMD).
//   2. scopeRoleSecrets.ts removes them from process.env as the first thing a
//      process does, which covers a secret that arrived another way: a
//      bare-metal install's backend/.env, or a worker thread's copy of the
//      API's environment.
//   3. assertRoleSecrets refuses to start a role whose own secrets are missing.
//
// src/__tests__/roleSecrets.contract.test.ts keeps the table true: every
// secret the source reads is listed, a role is granted a secret only if code
// it can load reads it, and withheld only if no code it can load does.
//
// This file is loaded before Sentry and before any other module has read the
// environment. What it imports is as plain as itself and imports nothing.

import { needsSupabaseProject } from "./auth/driver";
import { DEPLOYMENT_SECRET_GRANTS } from "./roleSecrets.deployment";

export const BACKEND_ROLES = [
  "api",
  "worker",
  "skill-sync",
  "storage-cors",
  "bootstrap",
  "storage-broker",
  "sign-in",
] as const;

/**
 * - `api`: the HTTP server (src/index.ts).
 * - `worker`: background jobs, as a process (src/worker.ts) or as a thread of
 *   the API (src/workerThread.ts).
 * - `skill-sync`: the one-shot skill catalog import (src/jobs/syncSkills.ts).
 * - `storage-cors`: the one-shot that prints the bucket CORS policy
 *   (docker/storage-cors.mjs).
 * - `bootstrap`: schema, migrations and first-account setup run by the
 *   deployment before any of the above (scripts/migrate.sh,
 *   scripts/vercel-start.sh). It is the only role that connects to Postgres
   as the owner of the schema.
 * - `storage-broker`: the private service that holds the bucket keys and the
 *   download-signing secret for the API (src/storageBroker.ts). It reaches
 *   the database only as the signed-in user whose token it was given, so it
 *   holds no database secret key. Optional: without STORAGE_BROKER_URL the
 *   API holds the bucket keys itself, as before.
 */
export type BackendRole = (typeof BACKEND_ROLES)[number];

export function isBackendRole(value: string): value is BackendRole {
  return (BACKEND_ROLES as readonly string[]).includes(value);
}

const SERVING = ["api", "worker"] as const;
const DATA = ["api", "worker", "skill-sync"] as const;
const API = ["api"] as const;
const BOOTSTRAP = ["bootstrap"] as const;
const BROKER = "storage-broker" as const;
// Where sign-in runs as a process of its own (src/signIn.ts). It is granted
// what makes a session and nothing that reaches Mike's data but as a user.
const SIGN_IN = "sign-in" as const;

// Checked here, so a role misspelt in the deployment's table fails the build.
const DEPLOYMENT_GRANTS: Readonly<Record<string, readonly BackendRole[]>> =
  DEPLOYMENT_SECRET_GRANTS;

/**
 * Every secret the backend or its deployment scripts read, and the roles that
 * read it. A role not listed for a secret never receives it.
 */
export const SECRET_GRANTS: Readonly<Record<string, readonly BackendRole[]>> = {
  ...DEPLOYMENT_GRANTS,

  // Database and object storage.
  SUPABASE_SECRET_KEY: [...DATA, "bootstrap"],
  // The runtime role's connection. Set, it also chooses the direct driver.
  MIKE_DATABASE_URL: DATA,
  // The built-in sign-in's own logins, which can do what that role cannot:
  // sign people in and change how they do, and find and delete an account.
  // The login a request's statements run on where requests act as their user
  // (DB_ACCESS_MODE=user on the direct driver). It bypasses nothing: the
  // database looks up each request's own session and row-level security
  // decides, so a copy of it reads nobody's rows.
  // The storage broker asks what a user may do with an object the same way.
  MIKE_USER_DATABASE_URL: [...API, BROKER, SIGN_IN],
  MIKE_AUTH_DATABASE_URL: [...API, SIGN_IN],
  MIKE_ACCOUNTS_DATABASE_URL: [...SERVING, SIGN_IN],
  // The API's grant of the bucket keys is withdrawn when it uses the storage
  // broker; see BROKER_HELD below. The broker serves the S3 and filesystem
  // drivers only.
  S3_ACCESS_KEY_ID: [...DATA, BROKER],
  S3_SECRET_ACCESS_KEY: [...DATA, BROKER],
  // The older names of the two above (lib/storageSettings.ts).
  R2_ACCESS_KEY_ID: [...DATA, BROKER],
  R2_SECRET_ACCESS_KEY: [...DATA, BROKER],
  AZURE_STORAGE_CONNECTION_STRING: DATA,
  // A key file's path, read by Google's own libraries: file storage
  // (STORAGE_DRIVER=gcs) in every role, Vertex AI in the serving ones.
  GOOGLE_APPLICATION_CREDENTIALS: DATA,
  REDIS_URL: [...SERVING, SIGN_IN],

  // Browser sessions and the Word add-in sign-in handoff: only the API
  // authenticates a request. AUTH_SESSION_SECRET hashes the built-in sign-in's.
  // The owner registers it in the database where requests act as their user
  // (scripts/migrate.sh session-secret).
  AUTH_SESSION_SECRET: [...API, SIGN_IN, ...BOOTSTRAP],
  GOOGLE_SIGN_IN_OAUTH_CLIENT_SECRET: [...API, SIGN_IN],
  // The mail server's password, for the links the built-in sign-in mails. The
  // API sends them itself: a job would have to carry the link, and so its token,
  // through a table that mike_app can read.
  SMTP_PASSWORD: [...API, SIGN_IN],
  SUPABASE_PUBLISHABLE_KEY: [...API, "bootstrap", BROKER],
  SUPABASE_ANON_KEY: [...API, "bootstrap", BROKER],
  AUTH_HANDOFF_ENCRYPTION_SECRET: [...API, SIGN_IN],
  // Proves to the database's request gate that a signed-in user's request
  // came through this backend (DB_ACCESS_MODE=user). The broker sends it
  // with the user's token to ask what the user may do with an object, and
  // scripts/migrate.sh registers its hash.
  SUPABASE_GATE_SECRET: [...API, BROKER, "bootstrap"],

  // Signing and at-rest encryption.
  DOWNLOAD_SIGNING_SECRET: [...DATA, BROKER],
  SPOTLIGHT_NONCE_SECRET: SERVING,
  MANIFEST_SIGNING_KEY: SERVING,
  // The sign-in encrypts authenticator secrets with a key derived from it.
  USER_API_KEYS_ENCRYPTION_SECRET: [...SERVING, SIGN_IN],
  MCP_CONNECTORS_ENCRYPTION_SECRET: SERVING,

  // Model providers. Jobs call models too (tabular extraction, memory
  // consolidation, playbook review).
  ANTHROPIC_API_KEY: SERVING,
  CLAUDE_API_KEY: SERVING,
  OPENAI_API_KEY: SERVING,
  GEMINI_API_KEY: SERVING,
  MISTRAL_API_KEY: SERVING,
  XAI_API_KEY: SERVING,
  OPENROUTER_API_KEY: SERVING,
  OPENCODE_API_KEY: SERVING,
  OLLAMA_API_KEY: SERVING,
  AI_GATEWAY_API_KEY: SERVING,
  VERCEL_AI_GATEWAY_API_KEY: SERVING,
  AZURE_API_KEY: SERVING,
  AZURE_FOUNDRY_API_KEY: SERVING,
  AWS_BEARER_TOKEN_BEDROCK: SERVING,
  // Read by the AWS SDK's own credential chain for Bedrock.
  AWS_ACCESS_KEY_ID: SERVING,
  AWS_SECRET_ACCESS_KEY: SERVING,
  AWS_SESSION_TOKEN: SERVING,
  GOOGLE_VERTEX_CREDENTIALS_JSON: SERVING,

  // Web search.
  BRAVE_SEARCH_API_KEY: SERVING,
  TAVILY_API_KEY: SERVING,
  DEEPSEEK_SEARCH_API_KEY: SERVING,

  // Google Drive, Workspace and connector OAuth clients. Jobs refresh tokens.
  GOOGLE_DRIVE_OAUTH_CLIENT_SECRET: SERVING,
  GOOGLE_DRIVE_PICKER_API_KEY: SERVING,
  GOOGLE_WORKSPACE_OAUTH_CLIENT_SECRET: SERVING,
  GOOGLE_MCP_OAUTH_CLIENT_SECRET: SERVING,
  SLACK_MCP_OAUTH_CLIENT_SECRET: SERVING,

  // The skill catalog's GitHub token.
  MIKE_SKILLS_GITHUB_TOKEN: ["skill-sync"],
  MIKE_WORKFLOWS_GITHUB_TOKEN: ["skill-sync"],

  // Error reporting.
  SENTRY_DSN: [...DATA, SIGN_IN],
  MIKE_BUILD_SENTRY_DSN: [...DATA, SIGN_IN],

  // The passwords Compose gives a new install's database logins (npm run
  // setup:secrets). Its services build the URLs above and DATABASE_URL from
  // them; the .env they are in reaches every service.
  MIKE_DB_OWNER_PASSWORD: BOOTSTRAP,
  MIKE_DB_AUTH_PASSWORD: BOOTSTRAP,
  MIKE_DB_APP_PASSWORD: BOOTSTRAP,
  MIKE_DB_ACCOUNTS_PASSWORD: BOOTSTRAP,

  // The schema owner's connection and first-account setup: deployment steps only.
  // scripts/vercel-start.sh copies the Vercel Supabase integration's names
  // for the keys Mike uses to Mike's own names.
  DATABASE_URL: BOOTSTRAP,
  // psql reads it when DATABASE_URL carries no password.
  PGPASSWORD: BOOTSTRAP,
  POSTGRES_URL_NON_POOLING: BOOTSTRAP,
  SUPABASE_SERVICE_ROLE_KEY: BOOTSTRAP,
  NEXT_PUBLIC_SUPABASE_ANON_KEY: BOOTSTRAP,
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: BOOTSTRAP,
  MIKE_ADMIN_PASSWORD: BOOTSTRAP,

  // Set on every service by the Vercel Supabase integration and read by
  // nothing here. Listed so that no serving process keeps them.
  POSTGRES_URL: BOOTSTRAP,
  POSTGRES_PRISMA_URL: BOOTSTRAP,
  POSTGRES_PASSWORD: BOOTSTRAP,
  // Also the bundled Compose Supabase's own secret: docker-compose.yml hands
  // it to Postgres, Auth, PostgREST and supabase-guard, and the backend's
  // env_file carries it from the compose-root .env. No backend role reads it.
  SUPABASE_JWT_SECRET: BOOTSTRAP,
};

/**
 * The secrets a role cannot start without. `production` ones are optional in
 * development, where the code falls back to an unsigned or unencrypted path.
 * SUPABASE_SECRET_KEY is asked for only where Supabase is used.
 * The API's own list is enforced, with format checks, by
 * validateRuntimeConfiguration (lib/runtimeConfig.ts); a test keeps the two in
 * step.
 */
export const REQUIRED_SECRETS: Readonly<
  Record<
    BackendRole,
    { always: readonly string[]; production: readonly string[] }
  >
> = {
  api: {
    always: ["SUPABASE_SECRET_KEY"],
    production: ["DOWNLOAD_SIGNING_SECRET", "USER_API_KEYS_ENCRYPTION_SECRET"],
  },
  worker: {
    always: ["SUPABASE_SECRET_KEY"],
    production: ["DOWNLOAD_SIGNING_SECRET", "USER_API_KEYS_ENCRYPTION_SECRET"],
  },
  "skill-sync": { always: ["SUPABASE_SECRET_KEY"], production: [] },
  "storage-cors": { always: [], production: [] },
  bootstrap: { always: ["DATABASE_URL"], production: [] },
  "storage-broker": {
    always: ["DOWNLOAD_SIGNING_SECRET", "SUPABASE_GATE_SECRET"],
    production: [],
  },
  "sign-in": {
    always: [
      "AUTH_SESSION_SECRET",
      "USER_API_KEYS_ENCRYPTION_SECRET",
      "MIKE_AUTH_DATABASE_URL",
      "MIKE_ACCOUNTS_DATABASE_URL",
      "MIKE_USER_DATABASE_URL",
    ],
    production: [],
  },
};

/**
 * What only the sign-in process holds where there is one: with these a
 * process can begin a session for any account, or reach the accounts. The API
 * names that process with SIGN_IN_URL, and is then started without them.
 */
export const SIGN_IN_HELD = [
  "MIKE_AUTH_DATABASE_URL",
  "MIKE_ACCOUNTS_DATABASE_URL",
  "AUTH_SESSION_SECRET",
  "GOOGLE_SIGN_IN_OAUTH_CLIENT_SECRET",
  "AUTH_HANDOFF_ENCRYPTION_SECRET",
] as const;

/** Whether this process is an API beside which sign-in runs as a process of its own. */
export function signInRunsElsewhere(
  roles: readonly BackendRole[],
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  // Only where requests act as their user: lib/auth/driver.ts, signInUrl.
  return roles.includes("api") && !roles.includes(SIGN_IN) && Boolean(env.SIGN_IN_URL?.trim())
    && env.DB_ACCESS_MODE?.trim().toLowerCase() === "user";
}

/**
 * What gives a process direct access to stored objects or lets it mint
 * download links: the bucket keys, the filesystem driver's root and the
 * download-signing secret. With STORAGE_BROKER_URL set the storage broker
 * holds them and the API must not.
 */
export const BROKER_HELD = [
  "S3_ACCESS_KEY_ID",
  "S3_SECRET_ACCESS_KEY",
  "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY",
  "DOWNLOAD_SIGNING_SECRET",
  "STORAGE_FS_ROOT",
] as const;

/** Whether a process running `roles` is configured to use the storage broker. */
export function usesStorageBroker(
  roles: readonly BackendRole[],
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return roles.includes("api") && Boolean(env.STORAGE_BROKER_URL?.trim());
}

/**
 * Why an API configured to use the storage broker must not start, or an
 * empty list. Checked before the environment is scoped, so it sees what the
 * process was really given: a key that reached the API and was then deleted
 * from process.env was still readable by it (its .env file, /proc/self/environ).
 */
export function storageBrokerViolations(
  roles: readonly BackendRole[],
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (!usesStorageBroker(roles, env)) return [];
  const problems: string[] = [];
  if (roles.includes("worker")) {
    problems.push(
      "WORKERS_MODE must be none: in-process workers would need the bucket keys",
    );
  }
  if (env.DB_JOBS_ENABLED === "false") {
    problems.push(
      "DB_JOBS_ENABLED must not be false: inline background work (cleanup, text extraction) would run in the API without a user to act for",
    );
  }
  for (const name of BROKER_HELD) {
    if (env[name]?.trim()) {
      problems.push(`${name} must not be set for the API when STORAGE_BROKER_URL is set`);
    }
  }
  return problems;
}

/** Stop an API that is told to use the broker but could bypass it. */
export function assertStorageBrokerSeparation(
  roles: readonly BackendRole[],
  env: NodeJS.ProcessEnv = process.env,
): void {
  const problems = storageBrokerViolations(roles, env);
  if (problems.length === 0) return;
  throw Object.assign(
    new Error(
      `The API is configured to use the storage broker (STORAGE_BROKER_URL) but:\n- ${problems.join(
        "\n- ",
      )}\n\nGive these settings to the storage-broker role only (docs/deployment.md, "Secrets by role").`,
    ),
    {
      code: "configuration_invalid",
      configurationFields: problems.map((problem) => problem.split(" ")[0].replace(/:$/, "")),
    },
  );
}

/**
 * What an unlisted variable's name has to look like to be treated as a
 * secret. The API and the worker keep unlisted variables: an operator's
 * model configuration may name any variable as a key
 * (MIKE_MODEL_CONFIG_JSON `apiKeyEnv`). The one-shot roles need nothing of
 * the kind, so for them a secret-shaped name that is not granted is withheld.
 */
const SECRET_SHAPED =
  /SECRET|PASSWORD|PASSWD|CREDENTIAL|(?:^|_)(?:KEY|TOKEN)(?:_|$)|_DSN$|(?:DATABASE|POSTGRES|REDIS)_[A-Z_]*URL/;

/** Whether a variable's name alone marks it as a secret. */
export function looksLikeSecret(name: string): boolean {
  return SECRET_SHAPED.test(name);
}

const KEEPS_UNLISTED: ReadonlySet<BackendRole> = new Set(SERVING);

/**
 * Where the database suites and their scripts look for the stack they run on,
 * its owner's connection among them (SUPABASE_TEST_DB_URL). Granted to nothing:
 * a backend started from a shell that is set up for them must not keep them.
 */
const TEST_ONLY = /^(?:SUPABASE|PG_DIRECT)_TEST_/;

function granted(name: string, roles: readonly BackendRole[]): boolean | null {
  if (TEST_ONLY.test(name)) return false;
  if (!Object.hasOwn(SECRET_GRANTS, name)) return null;
  return SECRET_GRANTS[name].some((role) => roles.includes(role));
}

/** The secrets one role is granted, sorted. */
export function secretsForRole(role: BackendRole): string[] {
  return Object.keys(SECRET_GRANTS)
    .filter((name) => SECRET_GRANTS[name].includes(role))
    .sort();
}

/**
 * The variables set in `env` that a process running `roles` must not hold.
 * Several roles in one process (the API with in-process workers) hold the
 * union of their grants.
 */
export function withheldSecrets(
  roles: readonly BackendRole[],
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const keepsUnlisted = roles.some((role) => KEEPS_UNLISTED.has(role));
  // An API using the broker without in-process workers loses the storage
  // grants; with workers it is refused at boot instead (it needs them).
  const brokered =
    usesStorageBroker(roles, env) && !roles.includes("worker")
      ? new Set<string>(BROKER_HELD)
      : null;
  const signedInElsewhere = signInRunsElsewhere(roles, env) ? new Set<string>(SIGN_IN_HELD) : null;
  // An API that acts as its users beside a worker keeps no credential that
  // bypasses row-level security. One environment file can then serve every
  // role: scripts/run-role.sh takes these out before the process starts. A
  // process started with them all the same is refused (runtimeConfig.ts).
  const actsAsUsersAlone = roles.length === 1 && roles[0] === "api"
    && env.DB_ACCESS_MODE?.trim().toLowerCase() === "user";
  const builtin = env.AUTH_DRIVER?.trim().toLowerCase() === "builtin";
  const bypassing = actsAsUsersAlone
    ? new Set(PRIVILEGED_DATABASE_SECRETS.filter((name) => !(builtin && !signedInElsewhere && SIGN_IN_LOGINS.includes(name))))
    : null;
  // No secret, but the API's setting: the process it names would otherwise
  // take itself for an API beside a sign-in process, and one environment
  // file serves both.
  const isSignIn = roles.includes(SIGN_IN) && !roles.includes("api");
  return Object.keys(env)
    .filter((name) => {
      if (isSignIn && name === "SIGN_IN_URL") return true;
      if (brokered?.has(name) && !roles.includes(BROKER)) return true;
      if (signedInElsewhere?.has(name) || bypassing?.has(name)) return true;
      const allowed = granted(name, roles);
      if (allowed !== null) return !allowed;
      return !keepsUnlisted && looksLikeSecret(name);
    })
    .sort();
}

/** Remove from `env` what `roles` must not hold. Returns the names removed. */
export function scopeEnvironment(
  roles: readonly BackendRole[],
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const removed = withheldSecrets(roles, env);
  for (const name of removed) delete env[name];
  return removed;
}

/**
 * The connections `role` opens itself. lib/db/driver.ts validates the settings.
 * MIKE_DATABASE_URL can only be missing where DB_DRIVER asks for the direct
 * driver: without either, the data goes through Supabase.
 */
function connections(role: BackendRole, env: NodeJS.ProcessEnv): string[] {
  const direct = env.DB_DRIVER?.trim().toLowerCase() === "postgres";
  const asUser = env.DB_ACCESS_MODE?.trim().toLowerCase() === "user";
  // An API that acts as its users and runs no workers has no use for the
  // runtime role's connection, and is refused if it is given it.
  const apiAlone = role === "api" && asUser && env.WORKERS_MODE === "none";
  const names = [
    ...(direct && !apiAlone ? ["MIKE_DATABASE_URL"] : []),
    ...(direct && asUser ? ["MIKE_USER_DATABASE_URL"] : []),
    // Beside a sign-in process the API has neither of the sign-in's logins.
    ...(env.AUTH_DRIVER?.trim().toLowerCase() === "builtin" && !signInRunsElsewhere([role], env)
      ? ["MIKE_AUTH_DATABASE_URL", "MIKE_ACCOUNTS_DATABASE_URL"]
      : []),
  ];
  return names.filter((name) => SECRET_GRANTS[name].includes(role));
}

/** The secrets `role` needs that `env` does not have. */
export function missingRoleSecrets(
  role: BackendRole,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const { always, production } = REQUIRED_SECRETS[role];
  const brokered = usesStorageBroker([role], env);
  const names = [
    ...always
      .filter((name) => name !== "SUPABASE_SECRET_KEY" || needsSupabaseProject(env))
      // The gate is the data API's. A broker given the login requests act on
      // asks the database directly, where there is no gate to pass.
      .filter((name) => name !== "SUPABASE_GATE_SECRET" || role !== BROKER || !env.MIKE_USER_DATABASE_URL?.trim()),
    ...(env.NODE_ENV === "production" ? production : []),
    ...connections(role, env),
  ];
  return [...new Set(names)]
    .filter((name) => !(brokered && (BROKER_HELD as readonly string[]).includes(name)))
    .filter((name) => !env[name]?.trim());
}

/**
 * Stop a role that cannot work. The error has the shape
 * validateRuntimeConfiguration throws, so a boot report carries the field
 * names and a fixed reason, never a value.
 */
export function assertRoleSecrets(
  role: BackendRole,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const missing = missingRoleSecrets(role, env);
  if (missing.length === 0) return;
  throw Object.assign(
    new Error(
      `The ${role} role cannot start without:\n- ${missing
        .map((name) => `${name} is required`)
        .join("\n- ")}\n\nSet it for this role (docs/deployment.md, "Secrets by role").`,
    ),
    {
      code: "configuration_invalid",
      configurationFields: missing,
      configurationReasons: Object.fromEntries(
        missing.map((name) => [name, "missing"]),
      ),
    },
  );
}

/**
 * The roles a Node process runs, from how it was started. The API runs
 * background work itself unless WORKERS_MODE=none hands it to a worker
 * process, so it then holds both roles' secrets.
 */
export function processRoles(input: {
  entry: string;
  mainThread: boolean;
  workersMode: string | undefined;
}): BackendRole[] {
  if (!input.mainThread) return ["worker"];
  if (input.entry.startsWith("worker")) return ["worker"];
  if (input.entry.startsWith("storageBroker")) return ["storage-broker"];
  if (input.entry.startsWith("signIn")) return ["sign-in"];
  if (input.entry.startsWith("syncSkills")) return ["skill-sync"];
  return input.workersMode === "none" ? ["api"] : ["api", "worker"];
}

/** `api`, `worker` or `api,worker` as given to scripts/run-role.sh. */
export function parseRoles(value: string): BackendRole[] {
  const names = value
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  if (names.length === 0) throw new Error("no role given");
  for (const name of names) {
    if (!isBackendRole(name)) {
      throw new Error(
        `unknown role '${name}' (expected one of: ${BACKEND_ROLES.join(", ")})`,
      );
    }
  }
  return names as BackendRole[];
}

/**
 * Of the credentials below, the built-in sign-in's own logins. Where the API
 * signs people in itself it has to hold them, whatever else it gives up.
 */
export const SIGN_IN_LOGINS: readonly string[] = ["MIKE_AUTH_DATABASE_URL", "MIKE_ACCOUNTS_DATABASE_URL"];

/**
 * Credentials that bypass row-level security or reach Postgres directly.
 * When the API serves requests as the signed-in user and runs no workers
 * (DB_ACCESS_MODE=user with WORKERS_MODE=none), it refuses to start if it was
 * given any of them: a copy of its environment must not be enough to read
 * another user's rows. MIKE_USER_DATABASE_URL is not one: that login reads
 * only what the session a request carries may read.
 */
export const PRIVILEGED_DATABASE_SECRETS: readonly string[] = [
  "SUPABASE_SECRET_KEY",
  "SUPABASE_SERVICE_ROLE_KEY",
  "SUPABASE_JWT_SECRET",
  "SUPABASE_RUN_TOKEN_SECRET",
  "DATABASE_URL",
  "MIKE_DATABASE_URL",
  "MIKE_AUTH_DATABASE_URL",
  "MIKE_ACCOUNTS_DATABASE_URL",
  "POSTGRES_URL",
  "POSTGRES_URL_NON_POOLING",
  "POSTGRES_PRISMA_URL",
  "POSTGRES_PASSWORD",
  "PGPASSWORD",
];
