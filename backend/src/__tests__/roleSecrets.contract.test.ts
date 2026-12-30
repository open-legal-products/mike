import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  BACKEND_ROLES,
  REQUIRED_SECRETS,
  SECRET_GRANTS,
  looksLikeSecret,
  type BackendRole,
} from "../lib/roleSecrets";
import { validateRuntimeConfiguration } from "../lib/runtimeConfig";

// The secret table in lib/roleSecrets.ts is only worth having while it is
// true. These tests read the source: which files each role's entry point can
// load, and which secrets those files read from the environment.

const BACKEND = path.resolve(__dirname, "../..");
const SRC = path.join(BACKEND, "src");
const REPOSITORY = path.resolve(BACKEND, "..");

/** The file a role's process starts from; everything it runs is loaded from here. */
const ENTRY_POINTS: Partial<Record<BackendRole, readonly string[]>> = {
  api: ["index.ts"],
  worker: ["worker.ts", "workerThread.ts"],
  "skill-sync": ["jobs/syncSkills.ts"],
  // docker/storage-cors.mjs loads exactly this module.
  "storage-cors": ["lib/origins.ts"],
  "storage-broker": ["storageBroker.ts"],
  "sign-in": ["signIn.ts"],
};

/** Deployment scripts stand in for an entry point for the bootstrap role. */
const BOOTSTRAP_SCRIPTS = [
  "backend/scripts/migrate.sh",
  "backend/scripts/vercel-start.sh",
  "backend/scripts/vercel-admin-user.mjs",
  "docker-compose.yml",
];

/**
 * Secrets no source line names: a library reads them, or the name is built
 * at run time. Each entry says where, and the test checks that place exists.
 */
const READ_INDIRECTLY: Record<string, { file: string; evidence: string }> = {
  // The AWS SDK's default credential chain, used for Bedrock.
  AWS_ACCESS_KEY_ID: { file: "lib/llm/cloudProviders.ts", evidence: "bedrock" },
  AWS_SECRET_ACCESS_KEY: { file: "lib/llm/cloudProviders.ts", evidence: "bedrock" },
  AWS_SESSION_TOKEN: { file: "lib/llm/cloudProviders.ts", evidence: "bedrock" },
  // Google's Application Default Credentials, used for Cloud Storage.
  GOOGLE_APPLICATION_CREDENTIALS: { file: "lib/storage/gcs.ts", evidence: "@google-cloud/storage" },
  // lib/mcp/oauth.ts reads `${envPrefix}_CLIENT_SECRET`.
  SLACK_MCP_OAUTH_CLIENT_SECRET: {
    file: "lib/mcp/providers.ts",
    evidence: '"SLACK_MCP_OAUTH"',
  },
};

/**
 * A file a role can load may read a secret the role is not granted, when the
 * reading happens only in functions the role never calls. Name the functions:
 * the test then checks that no other file the role can load mentions them.
 */
const UNCALLED_READERS: ReadonlyArray<{
  secret: string;
  role: BackendRole;
  file: string;
  functions: readonly string[];
}> = [
  // The worker loads runtimeConfig for its own settings. Sessions and the
  // sign-in handoff and the request gate are read there only by these three,
  // which the API calls.
  ...[
    "SUPABASE_PUBLISHABLE_KEY",
    "SUPABASE_ANON_KEY",
    "AUTH_HANDOFF_ENCRYPTION_SECRET",
    "SUPABASE_GATE_SECRET",
  ].map(
    (secret) => ({
      secret,
      role: "worker" as const,
      file: "lib/runtimeConfig.ts",
      functions: [
        "supabaseSessionConfiguration",
        "authHandoffEncryptionSecret",
        "validateRuntimeConfiguration",
      ],
    }),
  ),
  {
    secret: "AUTH_SESSION_SECRET",
    role: "worker",
    file: "lib/runtimeConfig.ts",
    functions: ["authSessionSecret", "validateRuntimeConfiguration"],
  },
  {
    secret: "GOOGLE_SIGN_IN_OAUTH_CLIENT_SECRET",
    role: "worker",
    file: "lib/runtimeConfig.ts",
    functions: ["googleSignIn"],
  },
  {
    secret: "MIKE_AUTH_DATABASE_URL",
    role: "worker",
    file: "lib/runtimeConfig.ts",
    functions: ["authDatabaseUrl", "validateRuntimeConfiguration"],
  },
  // The login requests act on (DB_ACCESS_MODE=user on the direct driver) is
  // the API's and the storage broker's. Every process loads the driver
  // settings, which ask whether it is set to choose a driver; its value is
  // read by userDatabaseUrl alone, and required by the startup check, which
  // the API runs.
  ...(["worker", "skill-sync"] as const).flatMap((role) => [
    {
      secret: "MIKE_USER_DATABASE_URL",
      role,
      file: "lib/db/driver.ts",
      functions: ["userDatabaseUrl"],
    },
    {
      secret: "MIKE_USER_DATABASE_URL",
      role,
      file: "lib/runtimeConfig.ts",
      functions: ["validateRuntimeConfiguration"],
    },
  ]),
  // The storage broker loads the driver settings to learn which secrets it
  // needs and which storage it serves. Choosing a driver asks only whether
  // MIKE_DATABASE_URL is set; its value is read by databaseUrl alone. The
  // Azure connection string is read by the startup warnings, which the broker
  // does not print.
  {
    secret: "MIKE_DATABASE_URL",
    role: "storage-broker",
    file: "lib/db/driver.ts",
    functions: ["databaseUrl"],
  },
  {
    secret: "AZURE_STORAGE_CONNECTION_STRING",
    role: "storage-broker",
    file: "lib/storageSettings.ts",
    functions: ["storageConfigurationWarnings"],
  },
];

/**
 * The sign-in process is the API's own `/auth` router in a process of its
 * own (signInApp.ts), so it can load whatever that router's imports reach:
 * the request middleware, and behind it the settings of the data API and of
 * file storage. It serves none of that. What it is not given, and why the
 * code it loads does not come to read it there, is said here by secret; the
 * process is run without them, through every route it serves, by the
 * sign-in suite of the plain-Postgres stack tests (docs/plain-postgres.md).
 */
const LOADED_NOT_SERVED: Readonly<Record<string, { evidence: [file: string, text: string]; because: string }>> = {
  ...Object.fromEntries(
    ["SUPABASE_SECRET_KEY", "SUPABASE_PUBLISHABLE_KEY", "SUPABASE_ANON_KEY", "SUPABASE_GATE_SECRET"].map((name) => [
      name,
      {
        evidence: ["lib/auth/signInProcess.ts", 'authDriver(env) !== "builtin"'] as [string, string],
        because: "it starts only with the backend's own sign-in on the direct driver, where nothing is Supabase's",
      },
    ]),
  ),
  MIKE_DATABASE_URL: {
    evidence: ["lib/auth/signInProcess.ts", 'dbAccessMode(env) !== "user"'],
    because: "it starts only where requests act as their user, and reads a profile as the person signing in",
  },
  ...Object.fromEntries(
    [
      "DOWNLOAD_SIGNING_SECRET",
      "S3_ACCESS_KEY_ID",
      "S3_SECRET_ACCESS_KEY",
      "R2_ACCESS_KEY_ID",
      "R2_SECRET_ACCESS_KEY",
      "AZURE_STORAGE_CONNECTION_STRING",
    ].map((name) => [
      name,
      {
        evidence: ["signInApp.ts", 'signInApp.use("/auth", authRouter)'] as [string, string],
        because: "it mounts the sign-in routes alone, and none of them reads, writes or signs a link to a file",
      },
    ]),
  ),
};

/** Set by the Vercel Supabase integration; no script of ours reads them. */
const SET_BY_AN_INTEGRATION = new Set([
  "POSTGRES_URL",
  "POSTGRES_PRISMA_URL",
  "POSTGRES_PASSWORD",
  "SUPABASE_JWT_SECRET",
]);

/** Read by psql itself, which every database step here runs. */
const READ_BY_PSQL = new Set(["PGPASSWORD"]);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      return name === "__tests__" ? [] : sourceFiles(full);
    }
    return /\.ts$/.test(name) && !/\.(test|d)\.ts$/.test(name) ? [full] : [];
  });
}

const SOURCES = new Map(
  sourceFiles(SRC).map((file) => [file, readFileSync(file, "utf8")]),
);

function resolveImport(from: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  // A `.js` specifier names the compiled file; its source is the `.ts`.
  const base = path.resolve(path.dirname(from), specifier.replace(/\.js$/, ""));
  for (const candidate of [`${base}.ts`, path.join(base, "index.ts")]) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

// Value imports only: `import type` loads nothing at run time.
const IMPORT =
  /(?:^|\n)\s*(?:import|export)\s+(type\s+)?[^;'"]*?from\s+["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)|require\(\s*["']([^"']+)["']\s*\)|(?:^|\n)\s*import\s+["']([^"']+)["']/g;

function reachable(entries: readonly string[]): Set<string> {
  const seen = new Set<string>();
  const queue = entries.map((entry) => path.join(SRC, entry));
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const match of SOURCES.get(file)!.matchAll(IMPORT)) {
      if (match[1]) continue;
      const target = resolveImport(
        file,
        match[2] ?? match[3] ?? match[4] ?? match[5],
      );
      if (target) queue.push(target);
    }
  }
  return seen;
}

function withoutComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

// The tables themselves name every secret and read none.
const TABLES = new Set([
  path.join(SRC, "lib/roleSecrets.ts"),
  path.join(SRC, "lib/roleSecrets.deployment.ts"),
]);

const CODE = new Map(
  [...SOURCES].map(([file, text]) => [
    file,
    TABLES.has(file) ? "" : withoutComments(text),
  ]),
);

/** `env.NAME`, `env["NAME"]`, or NAME as a quoted entry of a lookup table. */
function reads(file: string, name: string): boolean {
  return new RegExp(
    `\\benv\\.${name}\\b|["'\`]${name}["'\`]`,
  ).test(CODE.get(file)!);
}

function relative(file: string): string {
  return path.relative(SRC, file);
}

const REACH = Object.fromEntries(
  Object.entries(ENTRY_POINTS).map(([role, entries]) => [
    role,
    reachable(entries),
  ]),
) as Record<string, Set<string>>;

describe("secrets by role", () => {
  it("follows an import written with or without the compiled extension", () => {
    const from = path.join(SRC, "lib/llm/providers.ts");
    const target = path.join(SRC, "lib/llm/sdkProviders.ts");
    expect(resolveImport(from, "./sdkProviders.js")).toBe(target);
    expect(resolveImport(from, "./sdkProviders")).toBe(target);
    expect(resolveImport(from, "./pi/index.js")).toBe(
      path.join(SRC, "lib/llm/pi/index.ts"),
    );
    expect(resolveImport(from, "./pi")).toBe(path.join(SRC, "lib/llm/pi/index.ts"));
    // providers.ts loads sdkProviders.ts only through `import("./sdkProviders.js")`.
    expect(SOURCES.get(from)).toContain('import("./sdkProviders.js")');
    expect(REACH.api.has(target)).toBe(true);
  });

  it("lists every secret the source reads from the environment", () => {
    const unlisted = new Set<string>();
    for (const [file, code] of CODE) {
      for (const match of code.matchAll(
        /\benv\.([A-Z][A-Z0-9_]+)\b|\benv\[\s*["']([A-Z][A-Z0-9_]+)["']\s*\]/g,
      )) {
        const name = match[1] ?? match[2];
        if (looksLikeSecret(name) && !Object.hasOwn(SECRET_GRANTS, name)) {
          unlisted.add(`${name} (${relative(file)})`);
        }
      }
    }
    expect([...unlisted], [...unlisted].sort().join("\n")).toEqual([]);
  });

  it("grants each secret only to roles that exist", () => {
    for (const [name, roles] of Object.entries(SECRET_GRANTS)) {
      expect(roles.length, name).toBeGreaterThan(0);
      for (const role of roles) expect(BACKEND_ROLES, name).toContain(role);
    }
  });

  it("withholds a secret only from a role whose code cannot read it", () => {
    const problems: string[] = [];
    for (const [role, files] of Object.entries(REACH)) {
      for (const [name, roles] of Object.entries(SECRET_GRANTS)) {
        if (roles.includes(role as BackendRole)) continue;
        for (const file of files) {
          if (!reads(file, name)) continue;
          const proof = UNCALLED_READERS.find(
            (entry) =>
              entry.secret === name &&
              entry.role === role &&
              entry.file === relative(file),
          );
          if (!proof) {
            if (role === "sign-in" && Object.hasOwn(LOADED_NOT_SERVED, name)) continue;
            problems.push(`${role} can load ${relative(file)}, which reads ${name}`);
            continue;
          }
          for (const fn of proof.functions) {
            expect(CODE.get(file), `${fn} in ${proof.file}`).toMatch(
              new RegExp(`function ${fn}\\b`),
            );
            for (const other of files) {
              if (other === file) continue;
              if (new RegExp(`\\b${fn}\\b`).test(CODE.get(other)!)) {
                problems.push(
                  `${role} can load ${relative(other)}, which uses ${fn} (reads ${name})`,
                );
              }
            }
          }
        }
      }
    }
    expect(problems, problems.join("\n")).toEqual([]);
  });

  it("can point at why the sign-in process is not given each secret its code can load", () => {
    const reach = REACH["sign-in"]!;
    for (const [name, { evidence }] of Object.entries(LOADED_NOT_SERVED)) {
      expect(SECRET_GRANTS[name], name).not.toContain("sign-in");
      expect([...reach].some((file) => reads(file, name)), `sign-in loads nothing that reads ${name}`).toBe(true);
      expect(reach.has(path.join(SRC, evidence[0])), evidence[0]).toBe(true);
      expect(SOURCES.get(path.join(SRC, evidence[0])), name).toContain(evidence[1]);
    }
  });

  it("names only functions that exist as uncalled readers", () => {
    for (const proof of UNCALLED_READERS) {
      const file = path.join(SRC, proof.file);
      expect(reads(file, proof.secret), `${proof.file} reads ${proof.secret}`).toBe(true);
      expect(SECRET_GRANTS[proof.secret]).not.toContain(proof.role);
    }
  });

  it("grants a role only secrets its code reads", () => {
    const unread: string[] = [];
    for (const [role, files] of Object.entries(REACH)) {
      for (const [name, roles] of Object.entries(SECRET_GRANTS)) {
        if (!roles.includes(role as BackendRole)) continue;
        if (name in READ_INDIRECTLY) continue;
        if (![...files].some((file) => reads(file, name))) {
          unread.push(`${role} is granted ${name} but loads nothing that reads it`);
        }
      }
    }
    expect(unread, unread.join("\n")).toEqual([]);
  });

  it("can point at the code behind each indirectly read secret", () => {
    for (const [name, { file, evidence }] of Object.entries(READ_INDIRECTLY)) {
      expect(Object.hasOwn(SECRET_GRANTS, name), name).toBe(true);
      expect(SOURCES.get(path.join(SRC, file)), name).toContain(evidence);
      for (const role of SECRET_GRANTS[name]) {
        expect(REACH[role]?.has(path.join(SRC, file)), `${role} ${name}`).toBe(true);
      }
    }
  });

  it("grants the bootstrap role only what a deployment script uses", () => {
    const scripts = BOOTSTRAP_SCRIPTS.filter((file) =>
      existsSync(path.join(REPOSITORY, file)),
    )
      .map((file) => readFileSync(path.join(REPOSITORY, file), "utf8"))
      .join("\n");
    const onVercel = existsSync(
      path.join(REPOSITORY, "backend/scripts/vercel-start.sh"),
    );
    for (const [name, roles] of Object.entries(SECRET_GRANTS)) {
      if (!roles.includes("bootstrap")) continue;
      if (SET_BY_AN_INTEGRATION.has(name)) {
        expect(roles, name).toEqual(["bootstrap"]);
        continue;
      }
      if (READ_BY_PSQL.has(name)) {
        expect(roles, name).toEqual(["bootstrap"]);
        expect(scripts, name).toMatch(/\bpsql\b/);
        continue;
      }
      if (!onVercel && name !== "DATABASE_URL") continue;
      expect(new RegExp(`\\b${name}\\b`).test(scripts), name).toBe(true);
    }
  });

  it("starts every role through the launcher in each deployment", () => {
    // A tree without the Vercel start script has no Vercel processes to check.
    const read = (file: string) =>
      existsSync(path.join(REPOSITORY, file))
        ? readFileSync(path.join(REPOSITORY, file), "utf8")
        : null;
    // Every process the image, Compose or the Vercel script starts from this
    // image, and the role it must be started as.
    const starts: Array<[file: string, line: RegExp]> = [
      ["backend/Dockerfile", /^CMD \["bash", "\/app\/scripts\/run-role\.sh", "serving", /m],
      ["docker-compose.yml", /run-role\.sh", "skill-sync", "npm", "run", "sync:skills"\]/],
      ["docker-compose.yml", /run-role\.sh storage-cors node \/storage-cors\.mjs/],
      ["docker-compose.yml", /run-role\.sh", "worker", "node", "dist\/worker\.js"\]/],
      ["docker-compose.yml", /run-role\.sh", "sign-in", "node", "--enable-source-maps", "dist\/signIn\.js"\]/],
      ["docker-compose.yml", /run-role\.sh", "storage-broker", "node", "--enable-source-maps", "dist\/storageBroker\.js"\]/],
      ["docker-compose.yml", /exec bash \/app\/scripts\/run-role\.sh bootstrap bash \/app\/scripts\/migrate\.sh session-secret$/m],
      ["backend/scripts/vercel-start.sh", /"\$run_role" bootstrap bash "\$app_dir\/scripts\/migrate\.sh" up/],
      ["backend/scripts/vercel-start.sh", /"\$run_role" bootstrap node scripts\/vercel-admin-user\.mjs/],
      ["backend/scripts/vercel-start.sh", /exec bash "\$run_role" serving node --enable-source-maps dist\/index\.js/],
      ["backend/scripts/vercel-start.sh", /exec bash "\$run_role" worker node --enable-source-maps dist\/worker\.js/],
      // The retry loop too, not only each attempt: its sleep outlives the script.
      ["backend/scripts/vercel-start.sh", /^\s*bash "\$run_role" skill-sync bash -c "\$sync_retry" \S+ node --enable-source-maps dist\/jobs\/syncSkills\.js --fail-if-kept &$/m],
    ];
    expect(read("backend/Dockerfile")).not.toBeNull();
    expect(read("docker-compose.yml")).not.toBeNull();
    for (const [file, line] of starts) {
      const text = read(file);
      if (text !== null) expect(line.test(text), `${file} ${line}`).toBe(true);
    }
    // And none of the backend's own entry points is started bare beside them.
    for (const file of ["backend/Dockerfile", "docker-compose.yml", "backend/scripts/vercel-start.sh"]) {
      const bare = (read(file) ?? "")
        .split("\n")
        .filter((text) => /\bnode\b.*\bdist\/(?:index|worker|signIn|storageBroker|jobs\/)|npm", "(?:start|run)|node \/storage-cors/.test(text))
        .filter((text) => !/run-role|run_role/.test(text))
        .filter((text) => !/^\s*#(?!\s+command:)/.test(text));
      expect(bare, file).toEqual([]);
    }
  });

  it("requires of a role only secrets it is granted", () => {
    for (const role of BACKEND_ROLES) {
      const { always, production } = REQUIRED_SECRETS[role];
      for (const name of [...always, ...production]) {
        expect(SECRET_GRANTS[name], `${role} ${name}`).toContain(role);
      }
    }
  });

  it("keeps the API's required secrets in step with its boot validation", () => {
    const complete: NodeJS.ProcessEnv = {
      NODE_ENV: "production",
      SUPABASE_URL: "https://project.supabase.co",
      SUPABASE_PUBLISHABLE_KEY: "publishable",
      SUPABASE_SECRET_KEY: "secret",
      DOWNLOAD_SIGNING_SECRET: "d".repeat(64),
      USER_API_KEYS_ENCRYPTION_SECRET: "u".repeat(64),
      FRONTEND_URL: "https://mike.example",
      API_PUBLIC_URL: "https://mike.example/api",
    };
    expect(() => validateRuntimeConfiguration(complete)).not.toThrow();
    const { always, production } = REQUIRED_SECRETS.api;
    for (const name of [...always, ...production]) {
      expect(
        () => validateRuntimeConfiguration({ ...complete, [name]: "" }),
        name,
      ).toThrow(new RegExp(`${name} is required`));
    }
  });
});
