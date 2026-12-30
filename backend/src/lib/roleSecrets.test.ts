import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  assertRoleSecrets,
  assertStorageBrokerSeparation,
  storageBrokerViolations,
  missingRoleSecrets,
  parseRoles,
  processRoles,
  scopeEnvironment,
  secretsForRole,
  withheldSecrets,
} from "./roleSecrets";

const EVERYTHING: NodeJS.ProcessEnv = {
  NODE_ENV: "production",
  FRONTEND_URL: "https://mike.example",
  LLM_MAX_OUTPUT_TOKENS: "4096",
  SUPABASE_SECRET_KEY: "service",
  SUPABASE_PUBLISHABLE_KEY: "publishable",
  AUTH_HANDOFF_ENCRYPTION_SECRET: "handoff",
  DOWNLOAD_SIGNING_SECRET: "download",
  USER_API_KEYS_ENCRYPTION_SECRET: "user-keys",
  ANTHROPIC_API_KEY: "model",
  R2_SECRET_ACCESS_KEY: "storage",
  MIKE_SKILLS_GITHUB_TOKEN: "github",
  DATABASE_URL: "postgres://user:password@db/postgres",
  MIKE_ADMIN_PASSWORD: "admin",
  POSTGRES_PASSWORD: "postgres",
  // What scripts/pg-direct-stack.sh and stack-tests.yml set for the test suites.
  SUPABASE_TEST_DB_URL: "postgres://owner:password@db/postgres",
  SUPABASE_TEST_SERVICE_ROLE_KEY: "service",
  PG_DIRECT_TEST_OWNER_URL: "postgres://owner:password@db/postgres",
  // Named by an operator's model configuration; in no table.
  ACME_MODEL_API_KEY: "custom",
};

function kept(roles: Parameters<typeof scopeEnvironment>[0]): string[] {
  const env = { ...EVERYTHING };
  scopeEnvironment(roles, env);
  return Object.keys(env).sort();
}

describe("withheldSecrets", () => {
  it("keeps the worker's secrets and drops the API's sign-in ones", () => {
    const names = kept(["worker"]);
    expect(names).toContain("ANTHROPIC_API_KEY");
    expect(names).toContain("USER_API_KEYS_ENCRYPTION_SECRET");
    expect(names).not.toContain("AUTH_HANDOFF_ENCRYPTION_SECRET");
    expect(names).not.toContain("SUPABASE_PUBLISHABLE_KEY");
  });

  it("keeps direct database access and setup credentials away from serving roles", () => {
    for (const roles of [["api"], ["worker"], ["api", "worker"]] as const) {
      const names = kept(roles);
      expect(names).not.toContain("DATABASE_URL");
      expect(names).not.toContain("MIKE_ADMIN_PASSWORD");
      expect(names).not.toContain("POSTGRES_PASSWORD");
      expect(names).not.toContain("MIKE_SKILLS_GITHUB_TOKEN");
    }
  });

  it("keeps the credentials of the test suites away from every role", () => {
    for (const role of ["api", "worker", "skill-sync", "storage-cors", "bootstrap"] as const) {
      expect(kept([role]).filter((name) => name.includes("_TEST_"))).toEqual([]);
    }
  });

  it("gives a process running two roles both sets", () => {
    const names = kept(["api", "worker"]);
    expect(names).toContain("AUTH_HANDOFF_ENCRYPTION_SECRET");
    expect(names).toContain("ANTHROPIC_API_KEY");
  });

  it("leaves a serving role the variables it does not know", () => {
    expect(kept(["api"])).toContain("ACME_MODEL_API_KEY");
    expect(kept(["worker"])).toContain("ACME_MODEL_API_KEY");
  });

  it("gives the skill sync storage and GitHub, and no model or encryption key", () => {
    expect(kept(["skill-sync"])).toEqual([
      "DOWNLOAD_SIGNING_SECRET",
      "FRONTEND_URL",
      "LLM_MAX_OUTPUT_TOKENS",
      "MIKE_SKILLS_GITHUB_TOKEN",
      "NODE_ENV",
      "R2_SECRET_ACCESS_KEY",
      "SUPABASE_SECRET_KEY",
    ]);
  });

  it("gives the CORS step no secret at all, listed or not", () => {
    expect(kept(["storage-cors"])).toEqual([
      "FRONTEND_URL",
      "LLM_MAX_OUTPUT_TOKENS",
      "NODE_ENV",
    ]);
    expect(secretsForRole("storage-cors")).toEqual([]);
  });

  it("gives migrations the database and no application secret", () => {
    const names = kept(["bootstrap"]);
    expect(names).toContain("DATABASE_URL");
    expect(names).not.toContain("ANTHROPIC_API_KEY");
    expect(names).not.toContain("USER_API_KEYS_ENCRYPTION_SECRET");
    expect(names).not.toContain("ACME_MODEL_API_KEY");
  });

  it("reports names only for variables that are set", () => {
    expect(withheldSecrets(["api"], { NODE_ENV: "production" })).toEqual([]);
  });
});

describe("assertRoleSecrets", () => {
  it("accepts a role that has what it needs and ignores the rest", () => {
    expect(() =>
      assertRoleSecrets("skill-sync", { SUPABASE_SECRET_KEY: "service" }),
    ).not.toThrow();
  });

  it("names every missing secret, without a value", () => {
    let thrown: unknown;
    try {
      assertRoleSecrets("worker", { NODE_ENV: "production", SUPABASE_SECRET_KEY: " " });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({
      code: "configuration_invalid",
      configurationFields: [
        "SUPABASE_SECRET_KEY",
        "DOWNLOAD_SIGNING_SECRET",
        "USER_API_KEYS_ENCRYPTION_SECRET",
      ],
      configurationReasons: { SUPABASE_SECRET_KEY: "missing" },
    });
    expect((thrown as Error).message).toContain("The worker role cannot start without");
  });

  it("asks for the signing and encryption secrets only in production", () => {
    expect(missingRoleSecrets("worker", { SUPABASE_SECRET_KEY: "service" })).toEqual([]);
  });

  it("asks the sign-in process for the accounts' logins, the session secret and the login requests act on", () => {
    expect(missingRoleSecrets("sign-in", { AUTH_DRIVER: "builtin", DB_ACCESS_MODE: "user" }).sort()).toEqual([
      "AUTH_SESSION_SECRET",
      "MIKE_ACCOUNTS_DATABASE_URL",
      "MIKE_AUTH_DATABASE_URL",
      "MIKE_USER_DATABASE_URL",
      "USER_API_KEYS_ENCRYPTION_SECRET",
    ]);
  });

  it("asks the roles that read the database for its URL when they connect to it directly", () => {
    const env = { SUPABASE_SECRET_KEY: "service", DATABASE_URL: "owner", DB_DRIVER: " Postgres " };
    for (const role of ["api", "worker", "skill-sync"] as const) {
      expect(missingRoleSecrets(role, env), role).toEqual(["MIKE_DATABASE_URL"]);
      expect(missingRoleSecrets(role, { ...env, MIKE_DATABASE_URL: "postgres://" }), role).toEqual([]);
      expect(missingRoleSecrets(role, { ...env, DB_DRIVER: "supabase" }), role).toEqual([]);
    }
    expect(missingRoleSecrets("bootstrap", env)).toEqual([]);
    expect(missingRoleSecrets("storage-cors", env)).toEqual([]);
  });
});

describe("processRoles", () => {
  const api = { entry: "index.js", mainThread: true };
  it("reads the role from how the process was started", () => {
    expect(processRoles({ ...api, workersMode: undefined })).toEqual(["api", "worker"]);
    expect(processRoles({ ...api, workersMode: "inline" })).toEqual(["api", "worker"]);
    expect(processRoles({ ...api, workersMode: "none" })).toEqual(["api"]);
    expect(processRoles({ entry: "worker.js", mainThread: true, workersMode: "none" })).toEqual(["worker"]);
    expect(processRoles({ entry: "syncSkills.js", mainThread: true, workersMode: undefined })).toEqual(["skill-sync"]);
    expect(processRoles({ entry: "index.js", mainThread: false, workersMode: undefined })).toEqual(["worker"]);
    expect(processRoles({ entry: "signIn.js", mainThread: true, workersMode: undefined })).toEqual(["sign-in"]);
  });
});

describe("parseRoles", () => {
  it("refuses a role it does not know", () => {
    expect(parseRoles("api, worker")).toEqual(["api", "worker"]);
    expect(() => parseRoles("apy")).toThrow(/unknown role 'apy'/);
    expect(() => parseRoles("")).toThrow(/no role given/);
  });
});

// The launcher itself, staged the way the image lays it out: scripts/ beside
// dist/. The staged helper loads the TypeScript source, so this needs no build.
const BACKEND = path.resolve(__dirname, "../..");

describe.skipIf(process.platform === "win32")("scripts/run-role.sh", () => {
  let appDir: string;
  let launcher: string;

  beforeAll(() => {
    appDir = mkdtempSync(path.join(os.tmpdir(), "run-role-"));
    mkdirSync(path.join(appDir, "scripts"));
    mkdirSync(path.join(appDir, "dist"));
    launcher = path.join(appDir, "scripts/run-role.sh");
    copyFileSync(path.join(BACKEND, "scripts/run-role.sh"), launcher);
    writeFileSync(
      path.join(appDir, "dist/roleEnvironment.js"),
      `require(${JSON.stringify(require.resolve("tsx/cjs"))});\n` +
        `require(${JSON.stringify(path.join(BACKEND, "src/roleEnvironment.ts"))});\n`,
    );
  });
  afterAll(() => rmSync(appDir, { recursive: true, force: true }));

  function run(role: string, extra: NodeJS.ProcessEnv = {}) {
    return spawnSync("bash", [launcher, role, "env"], {
      env: { PATH: process.env.PATH, ...EVERYTHING, ...extra },
      encoding: "utf8",
    });
  }
  const names = (stdout: string) =>
    stdout.split("\n").map((line) => line.split("=")[0]).filter(Boolean);

  it("starts the command without the secrets the role is not granted", () => {
    const result = run("worker");
    expect(result.status).toBe(0);
    expect(names(result.stdout)).toContain("ANTHROPIC_API_KEY");
    expect(names(result.stdout)).toContain("FRONTEND_URL");
    expect(names(result.stdout)).not.toContain("AUTH_HANDOFF_ENCRYPTION_SECRET");
    expect(names(result.stdout)).not.toContain("DATABASE_URL");
  });

  it("picks the serving roles from WORKERS_MODE", () => {
    expect(names(run("serving").stdout)).toContain("AUTH_HANDOFF_ENCRYPTION_SECRET");
    const apiOnly = names(run("serving", { WORKERS_MODE: "none" }).stdout);
    expect(apiOnly).toContain("AUTH_HANDOFF_ENCRYPTION_SECRET");
    expect(apiOnly).not.toContain("MIKE_SKILLS_GITHUB_TOKEN");
  });

  // One environment file for the three processes of a deployment whose
  // requests act as their user (docs/deployment.md, "Sign-in as its own
  // process"): the launcher gives each what its role holds.
  describe("the three processes of a deployment that signs in elsewhere", () => {
    const login = (name: string) => `postgres://${name}:password@db/mike`;
    const shared: NodeJS.ProcessEnv = {
      DB_ACCESS_MODE: "user",
      AUTH_DRIVER: "builtin",
      WORKERS_MODE: "none",
      SIGN_IN_URL: "http://127.0.0.1:3003",
      MIKE_DATABASE_URL: login("mike_app"),
      MIKE_USER_DATABASE_URL: login("mike_user"),
      MIKE_AUTH_DATABASE_URL: login("mike_auth"),
      MIKE_ACCOUNTS_DATABASE_URL: login("mike_accounts"),
      AUTH_SESSION_SECRET: "session",
      GOOGLE_SIGN_IN_OAUTH_CLIENT_SECRET: "google",
      SMTP_PASSWORD: "mail",
    };
    const privileged = ["MIKE_DATABASE_URL", "DATABASE_URL", "SUPABASE_SECRET_KEY", "POSTGRES_PASSWORD"];
    const signsIn = ["MIKE_AUTH_DATABASE_URL", "MIKE_ACCOUNTS_DATABASE_URL", "AUTH_SESSION_SECRET", "GOOGLE_SIGN_IN_OAUTH_CLIENT_SECRET", "AUTH_HANDOFF_ENCRYPTION_SECRET"];

    it("starts the API with the login requests act on and nothing that reads past it or signs anybody in", () => {
      const api = names(run("serving", shared).stdout);
      expect(api).toContain("MIKE_USER_DATABASE_URL");
      expect(api).toContain("SIGN_IN_URL");
      expect(api).toContain("USER_API_KEYS_ENCRYPTION_SECRET");
      for (const name of [...privileged, ...signsIn]) expect(api, name).not.toContain(name);
    });

    it("starts the sign-in process with the accounts' logins and the session secret, and no login to the data", () => {
      const signIn = names(run("sign-in", shared).stdout);
      for (const name of ["MIKE_USER_DATABASE_URL", "MIKE_AUTH_DATABASE_URL", "MIKE_ACCOUNTS_DATABASE_URL", "AUTH_SESSION_SECRET", "GOOGLE_SIGN_IN_OAUTH_CLIENT_SECRET", "SMTP_PASSWORD", "USER_API_KEYS_ENCRYPTION_SECRET"]) {
        expect(signIn, name).toContain(name);
      }
      for (const name of [...privileged, "ANTHROPIC_API_KEY", "R2_SECRET_ACCESS_KEY", "DOWNLOAD_SIGNING_SECRET", "MIKE_SKILLS_GITHUB_TOKEN"]) {
        expect(signIn, name).not.toContain(name);
      }
    });

    it("starts the worker with the data login and no session secret", () => {
      const worker = names(run("worker", shared).stdout);
      expect(worker).toContain("MIKE_DATABASE_URL");
      expect(worker).toContain("MIKE_ACCOUNTS_DATABASE_URL");
      for (const name of ["AUTH_SESSION_SECRET", "MIKE_AUTH_DATABASE_URL", "MIKE_USER_DATABASE_URL", "GOOGLE_SIGN_IN_OAUTH_CLIENT_SECRET"]) {
        expect(worker, name).not.toContain(name);
      }
    });

    it("leaves an API that signs people in itself its sign-in, and one in service mode everything", () => {
      const { SIGN_IN_URL: _url, ...itself } = shared;
      const api = names(run("serving", itself).stdout);
      for (const name of ["MIKE_AUTH_DATABASE_URL", "MIKE_ACCOUNTS_DATABASE_URL", "AUTH_SESSION_SECRET"]) expect(api, name).toContain(name);
      expect(api).not.toContain("MIKE_DATABASE_URL");

      const { DB_ACCESS_MODE: _mode, WORKERS_MODE: _workers, ...service } = itself;
      const whole = names(run("serving", service).stdout);
      for (const name of ["MIKE_DATABASE_URL", "MIKE_AUTH_DATABASE_URL", "AUTH_SESSION_SECRET"]) expect(whole, name).toContain(name);
    });
  });

  it("runs nothing for a role it does not know", () => {
    const result = run("apy");
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("unknown role 'apy'");
  });
});

describe("storage broker", () => {
  const BROKERED: NodeJS.ProcessEnv = {
    STORAGE_BROKER_URL: "http://storage-broker:3002",
    SUPABASE_GATE_SECRET: "g".repeat(64),
    R2_ACCESS_KEY_ID: "id",
    R2_SECRET_ACCESS_KEY: "storage",
    DOWNLOAD_SIGNING_SECRET: "download",
    STORAGE_FS_ROOT: "/data",
    SUPABASE_SECRET_KEY: "service",
    SUPABASE_PUBLISHABLE_KEY: "publishable",
    ANTHROPIC_API_KEY: "model",
  };

  it("grants the broker the storage keys, the signing secret and the user path, never the database key", () => {
    expect(secretsForRole("storage-broker")).toEqual([
      "DOWNLOAD_SIGNING_SECRET",
      "MIKE_USER_DATABASE_URL",
      "R2_ACCESS_KEY_ID",
      "R2_SECRET_ACCESS_KEY",
      "S3_ACCESS_KEY_ID",
      "S3_SECRET_ACCESS_KEY",
      "SUPABASE_ANON_KEY",
      "SUPABASE_GATE_SECRET",
      "SUPABASE_PUBLISHABLE_KEY",
    ]);
    const withheld = withheldSecrets(["storage-broker"], BROKERED);
    expect(withheld).toContain("SUPABASE_SECRET_KEY");
    expect(withheld).toContain("ANTHROPIC_API_KEY");
    expect(withheld).not.toContain("R2_SECRET_ACCESS_KEY");
    expect(withheld).not.toContain("DOWNLOAD_SIGNING_SECRET");
  });

  it("takes the storage keys and signing secret from an API that uses the broker", () => {
    const withheld = withheldSecrets(["api"], BROKERED);
    for (const name of ["R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "DOWNLOAD_SIGNING_SECRET", "STORAGE_FS_ROOT"]) {
      expect(withheld, name).toContain(name);
    }
    expect(withheld).not.toContain("SUPABASE_GATE_SECRET");
    expect(withheld).not.toContain("ANTHROPIC_API_KEY");
  });

  it("leaves a deployment without STORAGE_BROKER_URL exactly as before", () => {
    const { STORAGE_BROKER_URL: _unused, ...plain } = BROKERED;
    for (const roles of [["api"], ["api", "worker"], ["worker"]] as const) {
      const withheld = withheldSecrets(roles, plain);
      expect(withheld, roles.join()).not.toContain("R2_SECRET_ACCESS_KEY");
      expect(withheld, roles.join()).not.toContain("DOWNLOAD_SIGNING_SECRET");
    }
    expect(storageBrokerViolations(["api", "worker"], plain)).toEqual([]);
    expect(missingRoleSecrets("api", { NODE_ENV: "production", SUPABASE_SECRET_KEY: "s", USER_API_KEYS_ENCRYPTION_SECRET: "u" })).toEqual([
      "DOWNLOAD_SIGNING_SECRET",
    ]);
  });

  it("keeps a standalone worker's keys even when it shares the API's settings", () => {
    const withheld = withheldSecrets(["worker"], BROKERED);
    expect(withheld).not.toContain("R2_SECRET_ACCESS_KEY");
    expect(withheld).not.toContain("DOWNLOAD_SIGNING_SECRET");
  });

  it("refuses an API that uses the broker but holds storage keys, runs workers or runs jobs inline", () => {
    expect(storageBrokerViolations(["api"], BROKERED)).toEqual([
      "R2_ACCESS_KEY_ID must not be set for the API when STORAGE_BROKER_URL is set",
      "R2_SECRET_ACCESS_KEY must not be set for the API when STORAGE_BROKER_URL is set",
      "DOWNLOAD_SIGNING_SECRET must not be set for the API when STORAGE_BROKER_URL is set",
      "STORAGE_FS_ROOT must not be set for the API when STORAGE_BROKER_URL is set",
    ]);
    const clean = { STORAGE_BROKER_URL: "http://storage-broker:3002" };
    expect(storageBrokerViolations(["api"], clean)).toEqual([]);
    expect(() => assertStorageBrokerSeparation(["api"], clean)).not.toThrow();
    expect(storageBrokerViolations(["api", "worker"], clean)[0]).toMatch(/^WORKERS_MODE must be none/);
    expect(storageBrokerViolations(["api"], { ...clean, DB_JOBS_ENABLED: "false" })[0]).toMatch(/^DB_JOBS_ENABLED/);
    expect(() => assertStorageBrokerSeparation(["api"], BROKERED)).toThrow(
      /R2_SECRET_ACCESS_KEY must not be set for the API/,
    );
    // The API no longer needs the signing secret to start.
    expect(missingRoleSecrets("api", { ...clean, NODE_ENV: "production", SUPABASE_SECRET_KEY: "s", USER_API_KEYS_ENCRYPTION_SECRET: "u" })).toEqual([]);
  });

  it("starts the broker as its own role", () => {
    expect(processRoles({ entry: "storageBroker.js", mainThread: true, workersMode: undefined })).toEqual(["storage-broker"]);
    expect(parseRoles("storage-broker")).toEqual(["storage-broker"]);
    expect(missingRoleSecrets("storage-broker", {})).toEqual(["DOWNLOAD_SIGNING_SECRET", "SUPABASE_GATE_SECRET"]);
    // Asking the database directly, it has a login in the gate secret's place.
    expect(missingRoleSecrets("storage-broker", { MIKE_USER_DATABASE_URL: "postgres://mike_user:x@db/mike" })).toEqual(["DOWNLOAD_SIGNING_SECRET"]);
    expect(secretsForRole("storage-broker")).not.toContain("MIKE_DATABASE_URL");
    expect(secretsForRole("worker")).not.toContain("MIKE_USER_DATABASE_URL");
  });
});
