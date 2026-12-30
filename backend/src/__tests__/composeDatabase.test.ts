// One docker-compose.yml serves new installs, on plain Postgres with a direct
// connection and the built-in sign-in, and ones from before that, on Supabase's
// services (docs/plain-postgres.md, "Docker Compose"). What tells them apart is
// MIKE_POSTGRES_IMAGE, which no older .env has. scripts/compose-db.test.sh runs
// the real thing.
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse as parseEnv } from "dotenv";
import { parse as parseYaml } from "yaml";
import { authDriver, signInUrl } from "../lib/auth/driver";
import { databaseDriver } from "../lib/db/driver";
import { signInConfigurationErrors } from "../lib/auth/signInProcess";
import { assertRoleSecrets, scopeEnvironment } from "../lib/roleSecrets";
import { validateRuntimeConfiguration, validateWorkerConfiguration } from "../lib/runtimeConfig";

const repoRoot = path.resolve(__dirname, "../../..");
const read = (relative: string) => readFileSync(path.join(repoRoot, relative), "utf8");

type Service = {
  image?: string;
  scale?: string;
  entrypoint?: string[];
  command?: string[];
  environment?: Record<string, string> | string[];
  env_file?: { path: string }[];
  depends_on?: string[] | Record<string, { condition: string }>;
};
const source = read("docker-compose.yml");
const services = (parseYaml(source, { merge: true }) as { services: Record<string, Service> }).services;

/** Compose's own interpolation, as far as the settings below use it: ${NAME:-default} and ${NAME:+alternative}, nested. */
function interpolate(text: string, env: Record<string, string>): string {
  let out = text;
  for (let previous = ""; previous !== out; ) {
    previous = out;
    out = out.replace(/\$\{([A-Z0-9_]+)(?::([-+])([^${}]*))?\}/g, (_, name: string, operator?: string, word = "") => {
      const value = env[name] ?? "";
      if (operator === "+") return value ? word : "";
      return value || (operator === "-" ? word : "");
    });
  }
  return out;
}

function environment(service: string, env: Record<string, string>): Record<string, string> {
  const raw = services[service].environment ?? {};
  const pairs = Array.isArray(raw)
    ? raw.map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)])
    : Object.entries(raw);
  return Object.fromEntries(pairs.map(([name, value]) => [name, interpolate(String(value ?? ""), env)]));
}

/** What its container gets: that, over the env files it names. */
function received(service: string, env: Record<string, string>, backendEnv: Record<string, string> = {}): Record<string, string> {
  const files = (services[service].env_file ?? []).map((file) => (file.path === ".env" ? env : backendEnv));
  return Object.assign({}, ...files, environment(service, env));
}

const template = parseEnv(read(".env.example"));
const DATABASE_SETTINGS = ["MIKE_POSTGRES_IMAGE", "SUPABASE_REPLICAS", "MIKE_DB_OWNER_PASSWORD", "MIKE_DB_APP_PASSWORD", "MIKE_DB_AUTH_PASSWORD", "MIKE_DB_ACCOUNTS_PASSWORD"];

/** Today's .env.example after `npm run setup:secrets`. */
const created = { ...template, MIKE_DB_OWNER_PASSWORD: "owner1", MIKE_DB_AUTH_PASSWORD: "auth2", MIKE_DB_APP_PASSWORD: "app3", MIKE_DB_ACCOUNTS_PASSWORD: "accounts4" };
/** One from before these settings existed. */
const older = Object.fromEntries(Object.entries(template).filter(([name]) => !DATABASE_SETTINGS.includes(name)));

describe("the Compose database settings", () => {
  it("leave an install without them where it was: Supabase's image, its passwords, PostgREST", () => {
    for (const env of [older, {}]) {
      expect(interpolate(services.db.image!, env)).toMatch(/^supabase\/postgres:17\./);
      expect(environment("db", env)).toMatchObject({ POSTGRES_PASSWORD: "postgres", PGDATA: "/var/lib/postgresql/data" });
      for (const service of ["auth", "rest", "gateway"]) expect(interpolate(services[service].scale!, env), service).toBe("1");
      expect(environment("rest", env).PGRST_DB_URI).toBe("postgres://authenticator:postgres@db:5432/postgres");
      expect(environment("auth", env).GOTRUE_DB_DATABASE_URL).toBe("postgres://supabase_auth_admin:postgres@db:5432/postgres");
      for (const service of ["db-init", "db-roles"]) expect(environment(service, env), service).toMatchObject({ PGPASSWORD: "postgres", PLAIN_POSTGRES: "" });
      // Blank is as good as unset: the backend goes through Supabase. A setting
      // of a new install that strayed into its .env does not change that.
      for (const MIKE_DB_APP_PASSWORD of ["", "app3"]) {
        for (const service of ["backend", "skill-sync"]) expect(environment(service, { ...env, MIKE_DB_APP_PASSWORD }).MIKE_DATABASE_URL, service).toBe("");
      }
      for (const service of ["backend", "frontend"]) expect(environment(service, env).AUTH_DRIVER, service).toBe("");
      expect(environment("backend", env)).toMatchObject({ MIKE_AUTH_DATABASE_URL: "", MIKE_ACCOUNTS_DATABASE_URL: "" });
    }
  });

  it("give the backend the login requests act on only where its password is set", () => {
    // Not one of the passwords setup creates: turning DB_ACCESS_MODE=user on is a choice.
    expect(template.MIKE_DB_USER_PASSWORD ?? "").toBe("");
    for (const env of [older, {}, created]) {
      expect(environment("backend", env).MIKE_USER_DATABASE_URL).toBe("");
      expect(environment("db-roles", env).MIKE_DB_USER_PASSWORD).toBe("");
    }
    const asUser = { ...created, MIKE_DB_USER_PASSWORD: "user5" };
    expect(environment("backend", asUser).MIKE_USER_DATABASE_URL).toBe("postgres://mike_user:user5@db:5432/postgres");
    expect(environment("db-roles", asUser).MIKE_DB_USER_PASSWORD).toBe("user5");
    // The worker's side of a split deployment is not given it.
    expect(environment("skill-sync", asUser).MIKE_USER_DATABASE_URL).toBeUndefined();
  });

  it("give a new install plain Postgres, connections that are not the owner's, its own sign-in, and nothing of Supabase's", () => {
    expect(interpolate(services.db.image!, created)).toMatch(/^postgres:17-/);
    expect(environment("db", created)).toMatchObject({ POSTGRES_PASSWORD: "owner1", PGDATA: "/var/lib/postgresql/data/pgdata" });
    for (const service of ["auth", "rest", "gateway"]) expect(interpolate(services[service].scale!, created), service).toBe("0");
    for (const service of ["backend", "frontend", "skill-sync"]) expect(environment(service, created).AUTH_DRIVER, service).toBe("builtin");
    expect(environment("backend", created)).toMatchObject({
      MIKE_AUTH_DATABASE_URL: "postgres://mike_auth:auth2@db:5432/postgres",
      MIKE_ACCOUNTS_DATABASE_URL: "postgres://mike_accounts:accounts4@db:5432/postgres",
    });
    for (const service of ["db-init", "db-roles"]) {
      // Not in the URLs, which psql is given as an argument and any user of the
      // machine can read in its process list.
      const { DATABASE_URL, DB = DATABASE_URL, PGPASSWORD } = environment(service, created);
      expect({ DATABASE_URL, DB, PGPASSWORD }, service).toEqual({
        DATABASE_URL: "postgres://postgres@db:5432/postgres", DB: "postgres://postgres@db:5432/postgres", PGPASSWORD: "owner1",
      });
    }
    for (const service of ["backend", "skill-sync"]) {
      const env = environment(service, created);
      expect(env.MIKE_DATABASE_URL, service).toBe("postgres://mike_app:app3@db:5432/postgres");
      expect(JSON.stringify(env), service).not.toMatch(/owner1/);
    }
    expect(JSON.stringify(environment("skill-sync", created))).not.toMatch(/auth2|accounts4/);
  });

  it("give every service that has the backend's data the same connection, the optional worker included", () => {
    const lines = source.split("\n").filter((line) => line.includes(" MIKE_DATABASE_URL=")).map((line) => line.replace(/^[\s#]*- /, ""));
    expect(lines).toHaveLength(3);
    expect(new Set(lines).size).toBe(1);
  });

  it("settle the driver themselves, whatever DB_DRIVER either env file has", () => {
    for (const env of [created, older]) {
      for (const service of ["backend", "skill-sync"]) {
        const container = received(service, { ...env, DB_DRIVER: "postgresql", AUTH_DRIVER: "gotrue" }, { DB_DRIVER: "supabase", AUTH_DRIVER: "nobody" });
        expect(databaseDriver(container), service).toBe(container.MIKE_DATABASE_URL ? "postgres" : "supabase");
        expect(container.DB_DRIVER, service).toBe("");
        expect(authDriver(container), service).toBe(env === created ? "builtin" : "supabase");
      }
    }
    // The optional worker and sign-in process too.
    expect(source.match(/^\s*(# +)?- DB_DRIVER=$/gm)).toHaveLength(4);
  });

  // docs/deployment.md, "Sign-in as its own process": what `docker compose
  // config` makes of the settings .env.example names for it, put through the
  // same launcher and the same startup checks each container runs.
  describe("with requests acting as their user", () => {
    const asUser = {
      ...created,
      COMPOSE_PROFILES: "user-mode",
      MIKE_DB_USER_PASSWORD: "user-password",
      WORKERS_MODE: "none",
      DB_ACCESS_MODE: "user",
      SIGN_IN_URL: "http://sign-in:3003",
    };
    const fromFiles = {
      DB_ACCESS_MODE: "user",
      SIGN_IN_URL: "http://sign-in:3003",
      TRUST_PROXY_HOPS: "1",
      AUTH_SESSION_SECRET: "s".repeat(64),
      USER_API_KEYS_ENCRYPTION_SECRET: "k".repeat(64),
      DOWNLOAD_SIGNING_SECRET: "d".repeat(64),
    };
    /** What the role's process is started with: the container's environment, less what run-role.sh takes out. */
    const started = (service: string, roles: Parameters<typeof scopeEnvironment>[0]) => {
      const container = received(service, asUser, fromFiles);
      const before = Object.keys(container);
      scopeEnvironment(roles, container);
      return { env: container, withheld: before.filter((name) => !(name in container)) };
    };

    it("starts the three of them only under the profile, each through the launcher as its own role", () => {
      for (const [service, role] of [["worker", "worker"], ["sign-in", "sign-in"], ["session-secret", "bootstrap"]] as const) {
        const definition = services[service] as Service & { profiles: string[]; command?: string[]; entrypoint?: string[] };
        expect(definition.profiles, service).toContain("user-mode");
        expect((definition.command ?? definition.entrypoint)!.slice(0, 3), service).toEqual(["bash", "/app/scripts/run-role.sh", role]);
      }
      expect((services["sign-in"] as Service & { ports?: unknown }).ports, "sign-in is published nowhere").toBeUndefined();
    });

    it("starts the API with nothing that reads past row-level security or signs anybody in, and it accepts that", () => {
      const { env, withheld } = started("backend", ["api"]);
      // The passwords the URLs are made from are in the same .env, which every container is given.
      const passwords = ["MIKE_DB_OWNER_PASSWORD", "MIKE_DB_APP_PASSWORD", "MIKE_DB_AUTH_PASSWORD", "MIKE_DB_ACCOUNTS_PASSWORD"];
      for (const name of ["MIKE_DATABASE_URL", "MIKE_AUTH_DATABASE_URL", "MIKE_ACCOUNTS_DATABASE_URL", "AUTH_SESSION_SECRET", ...passwords]) {
        expect(withheld, name).toContain(name);
        expect(env[name], name).toBeUndefined();
      }
      expect(env.MIKE_USER_DATABASE_URL).toBe("postgres://mike_user:user-password@db:5432/postgres");
      expect(env.SIGN_IN_URL).toBe("http://sign-in:3003");
      expect(() => assertRoleSecrets("api", env)).not.toThrow();
      expect(() => validateRuntimeConfiguration(env)).not.toThrow();
      // Had the launcher not taken them out, the API would refuse to start.
      expect(() => validateRuntimeConfiguration(received("backend", asUser, fromFiles))).toThrow(/must not be set for the API/);
    });

    it("starts the sign-in process with the accounts' logins and the secret, and no login to the data", () => {
      const { env } = started("sign-in", ["sign-in"]);
      expect(env.MIKE_DATABASE_URL).toBeUndefined();
      expect(env.MIKE_USER_DATABASE_URL).toBe("postgres://mike_user:user-password@db:5432/postgres");
      expect(env.MIKE_AUTH_DATABASE_URL).toContain("mike_auth:");
      expect(env.MIKE_ACCOUNTS_DATABASE_URL).toContain("mike_accounts:");
      expect(env.TRUST_PROXY_HOPS).toBe("1");
      // Its own address, which the shared .env has for the API, is not for it:
      // it would pass sign-in on to itself.
      expect(env.SIGN_IN_URL).toBeUndefined();
      expect(signInUrl(env)).toBeNull();
      expect(() => assertRoleSecrets("sign-in", env)).not.toThrow();
      expect(signInConfigurationErrors(env)).toEqual([]);
    });

    it("starts the worker with the login to the data and no session secret", () => {
      const { env } = started("worker", ["worker"]);
      expect(env.MIKE_DATABASE_URL).toContain("mike_app:");
      expect(env.MIKE_ACCOUNTS_DATABASE_URL).toContain("mike_accounts:");
      expect(env.AUTH_SESSION_SECRET).toBeUndefined();
      expect(env.MIKE_USER_DATABASE_URL).toBeUndefined();
      expect(() => assertRoleSecrets("worker", env)).not.toThrow();
      expect(() => validateWorkerConfiguration(env)).not.toThrow();
    });

    it("has the owner register the session secret before either process that needs it starts", () => {
      const { env } = started("session-secret", ["bootstrap"]);
      expect(env.AUTH_SESSION_SECRET).toBe(fromFiles.AUTH_SESSION_SECRET);
      expect(env.DATABASE_URL).toBe("postgres://postgres@db:5432/postgres");
      const waits = (service: string) => Object.keys((services[service] as Service & { depends_on: Record<string, unknown> }).depends_on);
      expect(waits("sign-in")).toContain("session-secret");
      expect(waits("backend")).toEqual(expect.arrayContaining(["session-secret", "sign-in", "worker"]));
    });

    it("leaves an install without the profile exactly as it was", () => {
      const container = received("backend", created, {});
      expect(container.SIGN_IN_URL).toBeUndefined();
      expect(container.MIKE_USER_DATABASE_URL ?? "").toBe("");
      const optional = (services.backend as Service & { depends_on: Record<string, { required?: boolean }> }).depends_on;
      for (const service of ["session-secret", "sign-in", "worker"]) expect(optional[service].required, service).toBe(false);
    });
  });

  it("publish the backend as an older install had it, on IPv4 and IPv6, and where a new install's .env says", () => {
    const [port] = (services.backend as Service & { ports: string[] }).ports;
    // No host part is every address of both families; "0.0.0.0:" is IPv4 only.
    expect(interpolate(port, {})).toBe("3001:3001");
    expect(interpolate(port, { BACKEND_BIND_ADDRESS: "127.0.0.1" })).toBe("127.0.0.1:3001:3001");
    expect(parseEnv(read(".env.example")).BACKEND_BIND_ADDRESS).toBe("127.0.0.1");
  });

  it("give the guard, which runs in the database's image, its own settings and nothing else", () => {
    const secrets = { ANTHROPIC_API_KEY: "hunter2", DOWNLOAD_SIGNING_SECRET: "hunter2", DB_VOLUME: "/elsewhere" };
    expect(Object.keys(received("db-guard", { ...created, ...secrets }, secrets)).sort()).toEqual(
      [...DATABASE_SETTINGS, "MIKE_DATABASE_URL_IS_SET"].sort(),
    );
  });

  it("start the database after the guard, and the schema after the logins and the sign-in's tables are there", () => {
    expect(services.db.depends_on).toMatchObject({ "db-guard": { condition: "service_completed_successfully" } });
    expect(services["db-init"].depends_on).toMatchObject({ "db-roles": { condition: "service_completed_successfully" } });
    expect(services["db-guard"].image).toBe(services.db.image);
  });
});

describe.skipIf(process.platform === "win32")("docker/db-guard.sh", () => {
  let volume: string;
  beforeEach(() => {
    volume = mkdtempSync(path.join(os.tmpdir(), "db-guard-"));
  });
  afterEach(() => rmSync(volume, { recursive: true, force: true }));

  const holds = {
    nothing: () => {},
    supabase: () => writeFileSync(path.join(volume, "PG_VERSION"), "17\n"),
    plain: () => {
      mkdirSync(path.join(volume, "pgdata"));
      writeFileSync(path.join(volume, "pgdata/PG_VERSION"), "17\n");
    },
  };

  /** The guard as Compose starts it: with its settings, and nothing of ours. */
  function guard(env: Record<string, string>, backendEnv?: Record<string, string>) {
    const [shell, script, mounted] = services["db-guard"].entrypoint!;
    expect([shell, script, mounted]).toEqual(["sh", "/db-guard.sh", "/var/lib/postgresql/data"]);
    const result = spawnSync(shell, [path.join(repoRoot, "docker/db-guard.sh"), volume], {
      env: { PATH: process.env.PATH ?? "", ...received("db-guard", env, backendEnv) },
      encoding: "utf8",
    });
    expect(result.stdout).toBe("");
    // Its messages name settings; none may repeat a password.
    expect(result.stderr).not.toMatch(/owner1|auth2|app3|accounts4|hunter2/);
    return { status: result.status, says: result.stderr };
  }

  it.each([
    ["an older install, first start", older, "nothing"],
    ["an older install with its data", older, "supabase"],
    ["an older install without any .env", {}, "supabase"],
    ["one with the settings of a new install, emptied", { ...older, ...Object.fromEntries(DATABASE_SETTINGS.map((name) => [name, ""])) }, "supabase"],
    ["a new install, first start", created, "nothing"],
    ["a new install with its data", created, "plain"],
    ["a DB_DRIVER, which says nothing here", { ...created, DB_DRIVER: "supabase" }, "plain", { DB_DRIVER: "post gres" }],
  ] as [string, Record<string, string>, keyof typeof holds, Record<string, string>?][])("lets %s through, without a word", (_, env, data, backendEnv) => {
    holds[data]();
    expect(guard(env, backendEnv)).toEqual({ status: 0, says: "" });
  });

  const STAYS = /stays on Supabase's sign-in and data API[\s\S]*Remove SUPABASE_REPLICAS and the four MIKE_DB_ passwords from \.env/;
  it.each<[string, Record<string, string>, keyof typeof holds, RegExp]>([
    ["a new, empty database beside an older install's data", created, "supabase", /already has a database, on Supabase's Postgres image[\s\S]*To keep the data, empty MIKE_POSTGRES_IMAGE/],
    ["the same before setup:secrets has run", { ...template }, "supabase", /already has a database/],
    ["an older .env on a new install's data", older, "plain", /is on plain Postgres, and \.env no longer says so/],
    ["no .env at all on a new install's data", {}, "plain", /Put back the lines it was made with/],
    ["a new install without its passwords", { ...template }, "nothing", /MIKE_DB_OWNER_PASSWORD is empty in \.env\. Run: npm run setup:secrets/],
    ["one without the backend's", { ...created, MIKE_DB_APP_PASSWORD: "" }, "plain", /MIKE_DB_APP_PASSWORD is empty/],
    ["Supabase's services on plain Postgres", { ...created, SUPABASE_REPLICAS: "" }, "plain", /Set SUPABASE_REPLICAS=0/],
    ["the same with a leftover setting that names another directory", { ...created, DB_VOLUME: os.tmpdir() }, "supabase", /already has a database/],
    ["an older install without Supabase's services", { ...older, SUPABASE_REPLICAS: "0" }, "supabase", STAYS],
    ["one with the backend's password", { ...older, MIKE_DB_APP_PASSWORD: "app3" }, "supabase", STAYS],
    ["one with both", { ...older, SUPABASE_REPLICAS: "0", MIKE_DB_APP_PASSWORD: "app3" }, "supabase", STAYS],
    ["one with a password for the owner or Auth, which Supabase's image fixes itself", { ...older, MIKE_DB_OWNER_PASSWORD: "owner1", MIKE_DB_AUTH_PASSWORD: "auth2" }, "supabase", STAYS],
    ["a URL that would be ignored", { ...older, MIKE_DATABASE_URL: "postgres://mike_app:hunter2@elsewhere/mike" }, "supabase", /Compose makes MIKE_DATABASE_URL itself/],
    ["a password that breaks a URL", { ...created, MIKE_DB_APP_PASSWORD: "app3@db/x" }, "plain", /MIKE_DB_APP_PASSWORD may contain only/],
  ])("refuses %s", (_, env, data, message) => {
    holds[data]();
    const { status, says } = guard(env);
    expect(status).toBe(1);
    expect(says).toMatch(message);
    expect(says).toContain("No database was started, and no data was changed.");
  });
});

/** A directory for the PATH whose `name`s note how they were called, and then do `then`. */
function standIns(directory: string, names: string[], then = "") {
  mkdirSync(directory, { recursive: true });
  for (const name of names) {
    writeFileSync(path.join(directory, name), `#!/usr/bin/env bash\nprintf '%s\\n' "${name} $*" >>"$CALLS"\n${then}\n`);
    chmodSync(path.join(directory, name), 0o755);
  }
  return `${directory}:${process.env.PATH}`;
}

describe.skipIf(process.platform === "win32")("the Compose database scripts", () => {
  let work: string;
  beforeEach(() => {
    work = mkdtempSync(path.join(os.tmpdir(), "compose-db-"));
  });
  afterEach(() => rmSync(work, { recursive: true, force: true }));

  const calls = () => {
    try {
      return readFileSync(path.join(work, "calls"), "utf8");
    } catch {
      return "";
    }
  };

  const run = (mode: string[], PATH: string) => spawnSync("bash", [path.join(work, "app/scripts/compose-db-roles.sh"), ...mode], {
    env: { PATH, CALLS: path.join(work, "calls"), ...environment("db-roles", created) }, encoding: "utf8", input: "",
  });

  it("pass no password on a command line, where every user of the machine could read it", () => {
    const { status, stderr } = run([], database());
    expect(status, stderr).toBe(0);
    expect(calls()).toMatch(/== psql postgres:\/\/postgres@db/);
    // What it is sent on stdin is noted on lines of its own.
    expect(calls().split("\n").filter((line) => /^== /.test(line)).join("\n")).not.toMatch(/owner1|auth2|app3|accounts4/);
  });

  /**
   * An /app/scripts, and a psql on a database that has its schema. Both note
   * what they are sent. migrate.sh has something to run if `pending`, and then
   * does `migrate`.
   */
  function database({ pending = true, migrate = "" } = {}) {
    const scripts = path.join(work, "app/scripts");
    mkdirSync(scripts, { recursive: true });
    for (const script of ["compose-db-roles.sh", "direct-driver-grants.sql", "plain-postgres-prelude.sql", "builtin-auth.sql"]) {
      copyFileSync(path.join(repoRoot, "backend/scripts", script), path.join(scripts, script));
    }
    writeFileSync(path.join(scripts, "migrate.sh"), `echo "== migrate $1" >>"$CALLS"\ncase $1 in status) ${pending ? "exit 2" : ""} ;; up) ${migrate} ;; esac\n`);
    const PATH = standIns(path.join(work, "bin"), ["pg_isready"]);
    writeFileSync(path.join(work, "bin/psql"), `#!/usr/bin/env bash
printf '\\n== psql %s\\n' "$*" >>"$CALLS"
case " $* " in
  *" -c "* | *" -tAc "* | *" -f "*) ;;
  *) cat >>"$CALLS" ;;
esac
case "$*" in
  *auth.users*) echo auth.users ;;
  *public.user_profiles*) echo user_profiles ;;
  *public.schema_migrations*) echo schema_migrations ;;
esac
`, { mode: 0o755 });
    return PATH;
  }

  /** db-init's own command, on that database. */
  function dbInit(env: Record<string, string>, state: Parameters<typeof database>[0] = {}) {
    rmSync(path.join(work, "calls"), { force: true });
    const PATH = database(state);
    const command = services["db-init"].command![0]
      .replace(/\$\$/g, () => "$").replace(/\/app\//g, `${work}/app/`);
    const { status } = spawnSync("bash", ["-c", command], {
      env: { PATH, CALLS: path.join(work, "calls"), ...environment("db-init", env) }, encoding: "utf8", timeout: 15_000,
    });
    return status;
  }
  const CLOSES = "alter role mike_app nologin";
  const OPENS = "alter role mike_app login";
  /** Those of `steps` that were taken, in the order they were. */
  const order = (...steps: string[]) => steps.filter((step) => calls().includes(step)).sort((x, y) => calls().indexOf(x) - calls().indexOf(y));

  it("give an older install's PostgREST all it had, and its database nothing of a direct login", () => {
    expect(dbInit(older)).toBe(0);
    expect(order("== migrate up", "grant all privileges on all tables in schema public to service_role", "notify pgrst"))
      .toEqual(["== migrate up", "grant all privileges on all tables in schema public to service_role", "notify pgrst"]);
    expect(calls()).not.toMatch(/mike_app|revoke/);
    // One that fails leaves things as they were.
    expect(dbInit(older, { migrate: "exit 1" })).not.toBe(0);
    expect(calls()).not.toContain("grant all");
  });

  it("close a new install's direct login before the migrations, and open it after what is taken back", () => {
    const steps = [CLOSES, "== migrate up", "revoke trigger, truncate, references on all tables", OPENS];
    expect(dbInit(created)).toBe(0);
    expect(order(...steps)).toEqual(steps);
    expect(calls()).not.toContain("grant all");

    expect(dbInit(created, { migrate: "exit 1" })).not.toBe(0);
    expect(order(...steps)).toEqual(steps.slice(0, 2));

    // With nothing to run, a backend that is connected is left alone.
    expect(dbInit(created, { pending: false })).toBe(0);
    expect(order(...steps)).toEqual(steps.slice(1));
  });

  it("neither close nor open it when Compose runs db-roles alone, and make the sign-in's tables after the logins", () => {
    const { status, stderr } = run([], database({ pending: true }));
    expect(status, stderr).toBe(0);
    expect(calls()).toMatch(/^\\set auth_driver builtin$/m);
    const steps = ["alter role mike_app with inherit bypassrls password", "create table if not exists auth.sso_providers"];
    expect(order(...steps)).toEqual(steps);
    expect(calls()).not.toContain(CLOSES);
    // The prelude opens it only without this.
    expect(calls()).toMatch(/^\\set mike_app_opens_later 1$/m);
  });
});
