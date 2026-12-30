import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const database = vi.hoisted(() => ({ version: vi.fn(), column: vi.fn(), accountsLogin: vi.fn(), accountsVersion: vi.fn() }));
vi.mock("../../db", () => ({
  createDb: () => ({
    rpc: async (name: string) => (expect(name).toBe("builtin_auth_version"), database.version()),
    from: (table: string) => ({ select: (column: string) => ({ limit: async () => database.column(`${table}.${column}`) }) }),
  }),
}));
vi.mock("../builtin/admin", () => ({
  verifyAccountsLogin: database.accountsLogin,
  accountsLoginDb: () => ({ rpc: async (name: string) => (expect(name).toBe("builtin_auth_version"), database.accountsVersion()) }),
}));

import { missingRoleSecrets, withheldSecrets } from "../../roleSecrets";
import { validateRuntimeConfiguration, validateWorkerConfiguration } from "../../runtimeConfig";
import { authDriver, sendsAuthMail } from "../driver";
import { verifyAuth } from "../verify";

/** All a production API needs with only Postgres behind it. */
const builtin: NodeJS.ProcessEnv = {
  NODE_ENV: "production",
  DB_DRIVER: "postgres",
  AUTH_DRIVER: "builtin",
  MIKE_DATABASE_URL: "postgres://mike_app:password@db:5432/mike",
  MIKE_AUTH_DATABASE_URL: "postgres://mike_auth:another-password@db:5432/mike",
  MIKE_ACCOUNTS_DATABASE_URL: "postgres://mike_accounts:a-third-password@db:5432/mike",
  AUTH_SESSION_SECRET: "0123456789abcdef0123456789abcdef", // gitleaks:allow
  DOWNLOAD_SIGNING_SECRET: "d".repeat(64),
  USER_API_KEYS_ENCRYPTION_SECRET: "u".repeat(64),
  STORAGE_DRIVER: "fs",
  TRUST_PROXY_HOPS: "1",
  FRONTEND_URL: "https://mike.example",
  API_PUBLIC_URL: "https://mike.example/api",
};

/** Field to reason, as a boot report gets them; null when the configuration is accepted. */
function failureOf(env: NodeJS.ProcessEnv, validate = validateRuntimeConfiguration) {
  try {
    validate(env);
    return null;
  } catch (error) {
    const { message, configurationReasons } = error as Error & { configurationReasons: Record<string, string> };
    for (const secret of [env.AUTH_SESSION_SECRET, env.MIKE_DATABASE_URL, env.MIKE_AUTH_DATABASE_URL, env.MIKE_ACCOUNTS_DATABASE_URL]) {
      if (secret) expect(message).not.toContain(secret);
    }
    return configurationReasons;
  }
}

describe("whether the backend mails links itself", () => {
  it("takes the built-in sign-in and a mail server", () => {
    expect(sendsAuthMail({ AUTH_DRIVER: "builtin", SMTP_HOST: "smtp.example" })).toBe(true);
    expect(sendsAuthMail({ AUTH_DRIVER: "builtin", SMTP_HOST: " " })).toBe(false);
    for (const AUTH_DRIVER of [undefined, "", "supabase"]) expect(sendsAuthMail({ AUTH_DRIVER, SMTP_HOST: "smtp.example" })).toBe(false);
  });

  it("gives the mail server's password to the API alone", () => {
    const env = { ...builtin, SMTP_PASSWORD: "a secret" };
    expect(withheldSecrets(["api"], env)).not.toContain("SMTP_PASSWORD");
    for (const role of ["worker", "skill-sync", "storage-cors"] as const) expect(withheldSecrets([role], env), role).toContain("SMTP_PASSWORD");
  });
});

describe("AUTH_DRIVER", () => {
  it("is Supabase Auth unless it says otherwise", () => {
    for (const value of [undefined, "", "supabase", " Supabase "]) expect(authDriver({ AUTH_DRIVER: value })).toBe("supabase");
    expect(authDriver({ AUTH_DRIVER: " Builtin" })).toBe("builtin");
    expect(() => authDriver({ AUTH_DRIVER: "gotrue" })).toThrow('AUTH_DRIVER must be "supabase" (the default) or "builtin"');
    expect(failureOf({ ...builtin, AUTH_DRIVER: "gotrue" })).toMatchObject({ AUTH_DRIVER: "invalid" });
  });

  it("needs no Supabase setting when it is builtin", () => {
    expect(failureOf(builtin)).toBeNull();
    expect(failureOf(builtin, validateWorkerConfiguration)).toBeNull();
    for (const role of ["api", "worker", "skill-sync"] as const) expect(missingRoleSecrets(role, builtin)).toEqual([]);
    // The Word add-in's sign-in handoff goes through a provider, so it is off.
    expect(failureOf({ ...builtin, WORD_ADDIN_URL: "https://word.example" })).toBeNull();
  });

  it("still asks for them when files are kept in Supabase, or people sign in there", () => {
    const files = { ...builtin, STORAGE_DRIVER: "supabase" };
    expect(failureOf(files)).toEqual({ SUPABASE_URL: "missing", SUPABASE_SECRET_KEY: "missing" });
    expect(failureOf(files, validateWorkerConfiguration)).toEqual({ SUPABASE_URL: "missing" });
    expect(missingRoleSecrets("worker", files)).toEqual(["SUPABASE_SECRET_KEY"]);
    const gotrue: NodeJS.ProcessEnv = { ...builtin, AUTH_DRIVER: "" };
    expect(failureOf(gotrue)).toEqual({ SUPABASE_URL: "missing", SUPABASE_PUBLISHABLE_KEY: "missing", SUPABASE_SECRET_KEY: "missing" });
    expect(missingRoleSecrets("worker", gotrue)).toEqual(["SUPABASE_SECRET_KEY"]);
    // And then not for the built-in sign-in's own.
    expect(failureOf({ ...gotrue, AUTH_SESSION_SECRET: "" })).not.toHaveProperty("AUTH_SESSION_SECRET");
  });

  it("refuses to be builtin without the direct database driver", () => {
    for (const change of [{ DB_DRIVER: "", MIKE_DATABASE_URL: "" }, { DB_DRIVER: "supabase" }]) {
      expect(failureOf({ ...builtin, ...change })).toEqual({ AUTH_DRIVER: "invalid" });
      expect(failureOf({ ...builtin, ...change }, validateWorkerConfiguration)).toEqual({ AUTH_DRIVER: "invalid" });
    }
    // The URL chooses that driver too, and a driver nobody knows is one problem, not two.
    expect(failureOf({ ...builtin, DB_DRIVER: "" })).toBeNull();
    expect(failureOf({ ...builtin, DB_DRIVER: "mysql" })).toEqual({ DB_DRIVER: "invalid" });
  });

  it("is never chosen by the database's settings", () => {
    const { AUTH_DRIVER: _, ...unset } = builtin;
    expect(authDriver(unset)).toBe("supabase");
  });

  it.each([
    ["missing", { AUTH_SESSION_SECRET: "" }, { AUTH_SESSION_SECRET: "missing" }],
    ["missing in development too", { NODE_ENV: "development", AUTH_SESSION_SECRET: undefined }, { AUTH_SESSION_SECRET: "missing" }],
    ["blank", { AUTH_SESSION_SECRET: " ".repeat(40) }, { AUTH_SESSION_SECRET: "too_short" }],
    ["short", { AUTH_SESSION_SECRET: "0123456789abcdef0123456789abcde" }, { AUTH_SESSION_SECRET: "too_short" }], // gitleaks:allow
    ["the template's", { AUTH_SESSION_SECRET: "replace-with-a-random-32-byte-hex-string" }, { AUTH_SESSION_SECRET: "placeholder" }],
    ["one the worker holds", { AUTH_SESSION_SECRET: "0123456789abcdef0123456789abcdef", DOWNLOAD_SIGNING_SECRET: "0123456789abcdef0123456789abcdef" }, { AUTH_SESSION_SECRET: "invalid" }], // gitleaks:allow
    ["fine, but the sign-in's own login is missing", { MIKE_AUTH_DATABASE_URL: "" }, { MIKE_AUTH_DATABASE_URL: "missing" }],
    ["fine, but the login for accounts is no URL", { MIKE_ACCOUNTS_DATABASE_URL: "host=db" }, { MIKE_ACCOUNTS_DATABASE_URL: "malformed" }],
    ["not random", { AUTH_SESSION_SECRET: "ab".repeat(40) }, { AUTH_SESSION_SECRET: "invalid" }],
    ["fine, but nobody said how many proxies there are", { TRUST_PROXY_HOPS: undefined }, { TRUST_PROXY_HOPS: "missing" }],
    ["fine, but nothing encrypts authenticator secrets", { NODE_ENV: "development", USER_API_KEYS_ENCRYPTION_SECRET: "" }, { USER_API_KEYS_ENCRYPTION_SECRET: "missing" }],
  ])("refuses to start when its secret is %s", (_name, change, reasons) => {
    expect(failureOf({ ...builtin, ...change })).toEqual(reasons);
  });

  it("gives the session secret to what signs people in, and to nothing that does a job", () => {
    expect(withheldSecrets(["api"], builtin)).toEqual([]);
    for (const role of ["worker", "skill-sync", "storage-cors", "storage-broker"] as const) {
      expect(withheldSecrets([role], builtin), role).toEqual(expect.arrayContaining(["AUTH_SESSION_SECRET", "MIKE_AUTH_DATABASE_URL"]));
    }
    // The owner's setup steps register it with the database (migrate.sh
    // session-secret); they have the owner's password already, and no login of the sign-in's.
    expect(withheldSecrets(["bootstrap"], builtin)).toContain("MIKE_AUTH_DATABASE_URL");
    expect(withheldSecrets(["bootstrap"], builtin)).not.toContain("AUTH_SESSION_SECRET");
    // A sign-in process holds both, and the API beside it neither.
    expect(withheldSecrets(["sign-in"], builtin)).not.toEqual(expect.arrayContaining(["AUTH_SESSION_SECRET"]));
    expect(withheldSecrets(["sign-in"], builtin)).not.toContain("MIKE_AUTH_DATABASE_URL");
    const beside = { ...builtin, DB_ACCESS_MODE: "user", WORKERS_MODE: "none", SIGN_IN_URL: "http://127.0.0.1:3003" };
    expect(withheldSecrets(["api"], beside)).toEqual(expect.arrayContaining(["AUTH_SESSION_SECRET", "MIKE_AUTH_DATABASE_URL", "MIKE_ACCOUNTS_DATABASE_URL", "MIKE_DATABASE_URL"]));
  });

  it("gives the worker the login for accounts and no other, and the skill sync neither", () => {
    const without = { ...builtin, MIKE_AUTH_DATABASE_URL: "", MIKE_ACCOUNTS_DATABASE_URL: "" };
    expect(missingRoleSecrets("api", without)).toEqual(["MIKE_AUTH_DATABASE_URL", "MIKE_ACCOUNTS_DATABASE_URL"]);
    expect(missingRoleSecrets("worker", without)).toEqual(["MIKE_ACCOUNTS_DATABASE_URL"]);
    expect(failureOf(without, validateWorkerConfiguration)).toEqual({ MIKE_ACCOUNTS_DATABASE_URL: "missing" });
    expect(missingRoleSecrets("skill-sync", without)).toEqual([]);
    expect(withheldSecrets(["worker"], builtin)).not.toContain("MIKE_ACCOUNTS_DATABASE_URL");
    expect(withheldSecrets(["skill-sync"], builtin)).toContain("MIKE_ACCOUNTS_DATABASE_URL");
    // GoTrue has neither.
    expect(missingRoleSecrets("api", { ...without, AUTH_DRIVER: "", SUPABASE_SECRET_KEY: "service" })).toEqual([]);
  });
});

describe("the startup check of whose accounts the database has", () => {
  beforeEach(() => {
    for (const [name, value] of Object.entries(builtin)) vi.stubEnv(name, value);
    database.column.mockResolvedValue({ data: [], error: null });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetAllMocks();
  });

  it("accepts the driver the database was set up for", async () => {
    database.version.mockResolvedValue({ data: 8, error: null });
    await expect(verifyAuth()).resolves.toBeUndefined();
    expect(database.accountsLogin).toHaveBeenCalledOnce();
    expect(database.column).toHaveBeenCalledExactlyOnceWith("user_profiles.mfa_on_login");
    vi.stubEnv("AUTH_DRIVER", "supabase");
    database.version.mockResolvedValue({ data: null, error: { code: "PGRST202" } });
    await expect(verifyAuth()).resolves.toBeUndefined();
    // GoTrue's deployments may be older than the column, and have no such login.
    expect(database.accountsLogin).toHaveBeenCalledOnce();
    expect(database.column).toHaveBeenCalledOnce();
  });

  it("refuses a login for accounts that can do more, and a schema that cannot say who needs a code", async () => {
    database.version.mockResolvedValue({ data: 8, error: null });
    database.accountsLogin.mockRejectedValueOnce(new Error("it may run too much"));
    await expect(verifyAuth()).rejects.toThrow("it may run too much");
    database.column.mockResolvedValue({ data: null, error: { code: "42703", message: "no such column" } });
    await expect(verifyAuth()).rejects.toMatchObject({ code: "configuration_invalid", message: expect.stringContaining("migrate.sh") });
    const away = { code: "ECONNREFUSED" };
    database.column.mockResolvedValue({ data: null, error: away });
    await expect(verifyAuth()).rejects.toBe(away);
  });

  it.each([
    ["GoTrue's accounts, or none", "builtin", null, "scripts/builtin-auth.sql"],
    ["accounts from before Better Auth", "builtin", 6, "before Better Auth"],
    ["a newer version", "builtin", 9, "version 9"],
    ["the built-in sign-in's accounts", "supabase", 1, "AUTH_DRIVER=builtin"],
  ])("refuses a database with %s", async (_name, driver, version, message) => {
    vi.stubEnv("AUTH_DRIVER", driver);
    database.version.mockResolvedValue(version === null ? { data: null, error: { code: "PGRST202" } } : { data: version, error: null });
    await expect(verifyAuth()).rejects.toMatchObject({
      code: "configuration_invalid",
      message: expect.stringContaining(message),
      configurationReasons: { AUTH_DRIVER: "invalid" },
    });
  });

  it("asks what it can of an API that acts as its users and was not given the runtime role's connection", async () => {
    vi.stubEnv("DB_ACCESS_MODE", "user");
    vi.stubEnv("WORKERS_MODE", "none");
    vi.stubEnv("MIKE_DATABASE_URL", "");
    vi.stubEnv("MIKE_USER_DATABASE_URL", "postgres://mike_user:a-fourth-password@db:5432/mike");
    // The version, on the login for accounts; the column is the worker's to check.
    database.accountsVersion.mockResolvedValue({ data: 8, error: null });
    await expect(verifyAuth()).resolves.toBeUndefined();
    expect(database.accountsLogin).toHaveBeenCalledOnce();
    expect(database.version).not.toHaveBeenCalled();
    expect(database.column).not.toHaveBeenCalled();
    database.accountsVersion.mockResolvedValue({ data: 7, error: null });
    await expect(verifyAuth()).rejects.toMatchObject({ code: "configuration_invalid", message: expect.stringContaining("version 7") });

    // With Supabase Auth it has no login that could ask.
    vi.stubEnv("AUTH_DRIVER", "supabase");
    database.accountsVersion.mockClear();
    await expect(verifyAuth()).resolves.toBeUndefined();
    expect(database.accountsVersion).not.toHaveBeenCalled();
    expect(database.version).not.toHaveBeenCalled();
  });

  it("asks nothing where Supabase is reached through its API", async () => {
    vi.stubEnv("DB_DRIVER", "supabase");
    await verifyAuth();
    expect(database.version).not.toHaveBeenCalled();
  });
});
