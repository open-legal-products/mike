import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { apiRunsWithoutWorkers, dbAccessMode } from "../dbAccessMode";
import { gateSecret } from "../userDb";
import { userModeConfigurationErrors, validateRuntimeConfiguration } from "../runtimeConfig";
import { signInUrl } from "../auth/driver";
import { signInRunsElsewhere, withheldSecrets } from "../roleSecrets";

const base = {
  NODE_ENV: "production",
  SUPABASE_URL: "https://project.supabase.co",
  SUPABASE_PUBLISHABLE_KEY: "publishable-key",
  FRONTEND_URL: "https://app.example.test",
  API_PUBLIC_URL: "https://app.example.test/api",
  DOWNLOAD_SIGNING_SECRET: "d".repeat(64),
  USER_API_KEYS_ENCRYPTION_SECRET: "u".repeat(64),
} as NodeJS.ProcessEnv;

describe("DB_ACCESS_MODE", () => {
  it("defaults to the secret-key path and accepts only known values", () => {
    expect(dbAccessMode({})).toBe("service");
    expect(dbAccessMode({ DB_ACCESS_MODE: "" })).toBe("service");
    expect(dbAccessMode({ DB_ACCESS_MODE: " Service " })).toBe("service");
    expect(dbAccessMode({ DB_ACCESS_MODE: "user" })).toBe("user");
    // A typo must not silently fall back to the mode that bypasses policies.
    expect(() => dbAccessMode({ DB_ACCESS_MODE: "users" })).toThrow(
      /DB_ACCESS_MODE must be "service" or "user"/,
    );
  });

  it("requires a real gate secret", () => {
    expect(() => gateSecret({})).toThrow(/SUPABASE_GATE_SECRET/);
    expect(() => gateSecret({ SUPABASE_GATE_SECRET: "short" })).toThrow(
      /at least 32 characters/,
    );
    expect(gateSecret({ SUPABASE_GATE_SECRET: ` ${"g".repeat(40)} ` })).toBe(
      "g".repeat(40),
    );
  });

  it("recognises the split deployment only by WORKERS_MODE=none", () => {
    expect(apiRunsWithoutWorkers({ WORKERS_MODE: "none" })).toBe(true);
    expect(apiRunsWithoutWorkers({ WORKERS_MODE: "thread" })).toBe(false);
    expect(apiRunsWithoutWorkers({})).toBe(false);
  });
});

describe("runtime configuration by database access mode", () => {
  it("counts a secret that role scoping already removed from the environment", () => {
    const split = {
      ...base,
      DB_ACCESS_MODE: "user",
      WORKERS_MODE: "none",
      SUPABASE_GATE_SECRET: "g".repeat(64),
    };
    expect(() => validateRuntimeConfiguration(split, ["DATABASE_URL"])).toThrow(
      /DATABASE_URL must not be set for the API/,
    );
    // Outside the split deployment the same start is unremarkable.
    expect(() =>
      validateRuntimeConfiguration(
        { ...base, SUPABASE_SECRET_KEY: "secret" },
        ["DATABASE_URL"],
      ),
    ).not.toThrow();
  });

  it("service mode still requires the secret key", () => {
    expect(() => validateRuntimeConfiguration(base)).toThrow(
      /SUPABASE_SECRET_KEY is required/,
    );
    expect(() =>
      validateRuntimeConfiguration({ ...base, SUPABASE_SECRET_KEY: "secret" }),
    ).not.toThrow();
  });

  it("rejects an unknown mode before serving", () => {
    expect(() =>
      validateRuntimeConfiguration({
        ...base,
        SUPABASE_SECRET_KEY: "secret",
        DB_ACCESS_MODE: "rls",
      }),
    ).toThrow(/DB_ACCESS_MODE must be "service" or "user"/);
  });

  it("user mode requires the gate secret", () => {
    expect(() =>
      validateRuntimeConfiguration({
        ...base,
        DB_ACCESS_MODE: "user",
        SUPABASE_SECRET_KEY: "secret",
      }),
    ).toThrow(/SUPABASE_GATE_SECRET is required when DB_ACCESS_MODE=user/);
  });

  it("refuses a gate secret that is also another secret, naming which and never the value", () => {
    const env = { ...base, DB_ACCESS_MODE: "user", SUPABASE_SECRET_KEY: "secret" };
    const failure = (() => {
      try {
        validateRuntimeConfiguration({ ...env, SUPABASE_GATE_SECRET: base.DOWNLOAD_SIGNING_SECRET });
      } catch (error) {
        return error as Error;
      }
      return null;
    })();
    expect(failure?.message).toMatch(/SUPABASE_GATE_SECRET must be a secret of its own, distinct from DOWNLOAD_SIGNING_SECRET/);
    expect(failure?.message).not.toContain("d".repeat(64));
    expect(() => validateRuntimeConfiguration({ ...env, SUPABASE_GATE_SECRET: "g".repeat(64) })).not.toThrow();
  });

  it("user mode with workers in the same process still needs the secret key", () => {
    const env = {
      ...base,
      DB_ACCESS_MODE: "user",
      SUPABASE_GATE_SECRET: "g".repeat(64),
    };
    expect(() => validateRuntimeConfiguration(env)).toThrow(
      /SUPABASE_SECRET_KEY is required while this process also runs workers/,
    );
    expect(() =>
      validateRuntimeConfiguration({ ...env, SUPABASE_SECRET_KEY: "secret" }),
    ).not.toThrow();
  });

  it("user mode on the direct driver asks for the login requests act on, not for the gate", () => {
    const { SUPABASE_URL: _url, SUPABASE_PUBLISHABLE_KEY: _key, ...withoutSupabase } = base as Record<string, string>;
    const data = "postgres://mike_app:password@db.example.test:5432/mike";
    const asUser = "postgres://mike_user:password@db.example.test:5432/mike";
    const direct = { ...base, DB_ACCESS_MODE: "user", MIKE_DATABASE_URL: data };

    // Supabase Auth on the direct driver: no gate secret, since nothing goes through PostgREST.
    expect(() => validateRuntimeConfiguration(direct)).toThrow(/MIKE_USER_DATABASE_URL is required/);
    expect(() => validateRuntimeConfiguration({ ...direct, MIKE_USER_DATABASE_URL: "not a url" })).toThrow(
      /MIKE_USER_DATABASE_URL must be a URL/,
    );
    // With workers in the process, account deletion and memory consolidation
    // reach Supabase Auth's administration from here, whatever the database driver.
    expect(() => validateRuntimeConfiguration({ ...direct, MIKE_USER_DATABASE_URL: asUser })).toThrow(
      /SUPABASE_SECRET_KEY is required while this process also runs workers/,
    );
    expect(() =>
      validateRuntimeConfiguration({ ...direct, MIKE_USER_DATABASE_URL: asUser, SUPABASE_SECRET_KEY: "secret" }),
    ).not.toThrow();
    // Beside a worker the API has no use for either.
    const { MIKE_DATABASE_URL: _direct, ...beside } = direct;
    expect(() =>
      validateRuntimeConfiguration({ ...beside, MIKE_USER_DATABASE_URL: asUser, WORKERS_MODE: "none" }),
    ).not.toThrow();

    // The built-in sign-in needs no Supabase project at all.
    const builtin = {
      ...withoutSupabase,
      DB_ACCESS_MODE: "user",
      AUTH_DRIVER: "builtin",
      AUTH_SESSION_SECRET: randomBytes(32).toString("hex"),
      TRUST_PROXY_HOPS: "1",
      MIKE_DATABASE_URL: data,
      MIKE_USER_DATABASE_URL: asUser,
      MIKE_AUTH_DATABASE_URL: "postgres://mike_auth:password@db.example.test:5432/mike",
      MIKE_ACCOUNTS_DATABASE_URL: "postgres://mike_accounts:password@db.example.test:5432/mike",
    };
    expect(() => validateRuntimeConfiguration(builtin)).not.toThrow();

    // With workers in the process it still needs the runtime role's connection.
    const { MIKE_DATABASE_URL: _data, ...alone } = builtin;
    expect(() => validateRuntimeConfiguration(alone)).toThrow(
      /MIKE_DATABASE_URL is required while this process also runs workers/,
    );
    // Without them it must not have it, and keeps the sign-in's own logins.
    expect(() => validateRuntimeConfiguration({ ...alone, WORKERS_MODE: "none" })).not.toThrow();
    expect(() => validateRuntimeConfiguration({ ...builtin, WORKERS_MODE: "none" })).toThrow(
      /MIKE_DATABASE_URL must not be set for the API/,
    );
    expect(() => validateRuntimeConfiguration({ ...alone, WORKERS_MODE: "none" }, ["MIKE_DATABASE_URL"])).toThrow(
      /MIKE_DATABASE_URL must not be set for the API/,
    );
    // Supabase Auth has no such logins to keep.
    expect(() =>
      validateRuntimeConfiguration({
        ...base, DB_ACCESS_MODE: "user", WORKERS_MODE: "none", MIKE_USER_DATABASE_URL: asUser,
        MIKE_ACCOUNTS_DATABASE_URL: "postgres://mike_accounts:password@db.example.test:5432/mike",
      }),
    ).toThrow(/MIKE_ACCOUNTS_DATABASE_URL must not be set for the API/);
  });

  it("an API beside a sign-in process holds nothing that signs anybody in", () => {
    const { SUPABASE_URL: _url, SUPABASE_PUBLISHABLE_KEY: _key, ...withoutSupabase } = base as Record<string, string>;
    const login = (name: string) => `postgres://${name}:password@db.example.test:5432/mike`;
    const api = {
      ...withoutSupabase,
      DB_ACCESS_MODE: "user",
      AUTH_DRIVER: "builtin",
      WORKERS_MODE: "none",
      TRUST_PROXY_HOPS: "1",
      MIKE_USER_DATABASE_URL: login("mike_user"),
      SIGN_IN_URL: "http://sign-in.internal:3003",
    };
    expect(() => validateRuntimeConfiguration(api)).not.toThrow();

    // Neither given to it nor found in what it was started with.
    const held: Record<string, string> = {
      MIKE_AUTH_DATABASE_URL: login("mike_auth"),
      MIKE_ACCOUNTS_DATABASE_URL: login("mike_accounts"),
      AUTH_SESSION_SECRET: randomBytes(32).toString("hex"),
      GOOGLE_SIGN_IN_OAUTH_CLIENT_SECRET: randomBytes(16).toString("hex"),
      AUTH_HANDOFF_ENCRYPTION_SECRET: randomBytes(32).toString("hex"),
    };
    for (const [name, value] of Object.entries(held)) {
      const refusal = new RegExp(`${name} must not be set for the API when SIGN_IN_URL is set`);
      expect(() => validateRuntimeConfiguration({ ...api, [name]: value }), name).toThrow(refusal);
      expect(() => validateRuntimeConfiguration(api, [name]), name).toThrow(refusal);
    }
    expect(() => validateRuntimeConfiguration({ ...api, MIKE_DATABASE_URL: login("mike_app") })).toThrow(
      /MIKE_DATABASE_URL must not be set for the API/,
    );

    // It is one arrangement, and says so when asked for another.
    expect(() => validateRuntimeConfiguration({ ...api, SIGN_IN_URL: "sign-in:3003" })).toThrow(/SIGN_IN_URL/);
    const needsAll = /SIGN_IN_URL needs AUTH_DRIVER=builtin, the direct database driver and WORKERS_MODE=none/;
    const { WORKERS_MODE: _mode, ...withWorkers } = api;
    expect(() => validateRuntimeConfiguration({ ...withWorkers, MIKE_DATABASE_URL: login("mike_app") })).toThrow(needsAll);
    expect(() =>
      validateRuntimeConfiguration({ ...base, DB_ACCESS_MODE: "user", WORKERS_MODE: "none", MIKE_USER_DATABASE_URL: login("mike_user"), SIGN_IN_URL: api.SIGN_IN_URL }),
    ).toThrow(needsAll);
    const { DB_ACCESS_MODE: _access, MIKE_USER_DATABASE_URL: _user, ...service } = api;
    // With the mode off it is not read at all: the API signs people in
    // itself, with everything that takes, and is not started without it.
    const back = { ...service, MIKE_DATABASE_URL: login("mike_app"), ...held, GOOGLE_SIGN_IN_OAUTH_CLIENT_ID: "client-id" };
    expect(() => validateRuntimeConfiguration(back)).not.toThrow();
    expect(signInUrl(back)).toBeNull();
    expect(signInUrl({ ...back, DB_ACCESS_MODE: "service" })).toBeNull();
    expect(signInUrl(api)).toBe("http://sign-in.internal:3003");
    expect(withheldSecrets(["api"], { ...back, WORKERS_MODE: "none" })).toEqual([]);
  });

  it("user mode refuses to run background work inline", () => {
    const env = {
      ...base,
      DB_ACCESS_MODE: "user",
      SUPABASE_GATE_SECRET: "g".repeat(64),
      SUPABASE_SECRET_KEY: "secret",
    };
    expect(() =>
      validateRuntimeConfiguration({ ...env, DB_JOBS_ENABLED: "false" }),
    ).toThrow(/DB_JOBS_ENABLED must not be false when DB_ACCESS_MODE=user/);
    expect(() =>
      validateRuntimeConfiguration({ ...env, DB_JOBS_ENABLED: "true" }),
    ).not.toThrow();
    // Service mode keeps the inline path it has today.
    expect(() =>
      validateRuntimeConfiguration({
        ...base,
        SUPABASE_SECRET_KEY: "secret",
        DB_JOBS_ENABLED: "false",
      }),
    ).not.toThrow();
  });

  it("the split deployment starts with no privileged database secret", () => {
    expect(() =>
      validateRuntimeConfiguration({
        ...base,
        DB_ACCESS_MODE: "user",
        WORKERS_MODE: "none",
        SUPABASE_GATE_SECRET: "g".repeat(64),
      }),
    ).not.toThrow();
  });

  it.each([
    "SUPABASE_SECRET_KEY",
    "SUPABASE_SERVICE_ROLE_KEY",
    "SUPABASE_JWT_SECRET",
    "DATABASE_URL",
    "POSTGRES_URL",
    "POSTGRES_URL_NON_POOLING",
    "POSTGRES_PRISMA_URL",
    "POSTGRES_PASSWORD",
    "PGPASSWORD",
  ])("the split deployment refuses to start while %s is present", (name) => {
    expect(() =>
      validateRuntimeConfiguration({
        ...base,
        DB_ACCESS_MODE: "user",
        WORKERS_MODE: "none",
        SUPABASE_GATE_SECRET: "g".repeat(64),
        [name]: "anything",
      }),
    ).toThrow(new RegExp(`${name} must not be set for the API`));
  });

  it("user mode's own checks are one list, in the order an operator meets them", () => {
    const login = (name: string) => `postgres://${name}:password@db.example.test:5432/mike`;
    expect(userModeConfigurationErrors({ ...base, DB_ACCESS_MODE: "user", WORKERS_MODE: "none", SUPABASE_GATE_SECRET: "g".repeat(64) })).toEqual([]);
    expect(
      userModeConfigurationErrors({ DB_ACCESS_MODE: "user", DB_DRIVER: "postgres", DB_JOBS_ENABLED: "false", MIKE_AUTH_DATABASE_URL: login("mike_auth") })
        .map((problem) => problem.split(" ")[0]),
    ).toEqual(["MIKE_USER_DATABASE_URL", "SUPABASE_URL", "SUPABASE_PUBLISHABLE_KEY", "DB_JOBS_ENABLED", "MIKE_DATABASE_URL", "SUPABASE_SECRET_KEY"]);
    // One sentence for what in-process workers need, on either driver.
    const needs = /^SUPABASE_SECRET_KEY is required while this process also runs workers \(set WORKERS_MODE=none and run a separate worker to remove it\)$/;
    for (const driver of [{}, { DB_DRIVER: "postgres", MIKE_USER_DATABASE_URL: login("mike_user"), MIKE_DATABASE_URL: login("mike_app") }]) {
      expect(userModeConfigurationErrors({ ...base, ...driver, DB_ACCESS_MODE: "user", SUPABASE_GATE_SECRET: "g".repeat(64) })).toEqual([expect.stringMatching(needs)]);
    }
  });

  it("every reader of SIGN_IN_URL takes the same value for unset", () => {
    // Only slashes is no address: the API then signs people in itself, is
    // started with what that takes, and is checked for it.
    for (const value of [undefined, "", "  ", "/"]) {
      const env = { DB_ACCESS_MODE: "user", AUTH_DRIVER: "builtin", DB_DRIVER: "postgres", WORKERS_MODE: "none", SIGN_IN_URL: value, AUTH_SESSION_SECRET: "s".repeat(64) };
      expect(signInUrl(env), String(value)).toBeNull();
      expect(signInRunsElsewhere(["api"], env)).toBe(false);
      expect(withheldSecrets(["api"], env)).not.toContain("AUTH_SESSION_SECRET");
      expect(userModeConfigurationErrors(env).join()).not.toMatch(/SIGN_IN_URL/);
    }
  });
});
