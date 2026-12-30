import { describe, expect, it } from "vitest";
import { missingRoleSecrets } from "../../roleSecrets";
import { validateRuntimeConfiguration } from "../../runtimeConfig";
import { databaseConfigurationErrors, databaseDriver, databaseUrl, describeDatabaseDriver } from "../driver";

// Which driver a deployment gets, for every combination of the two settings that
// decide it (docs/plain-postgres.md has the same table). The first two rows are
// what no upgrade may change: every deployment from before the direct driver has
// neither setting.

const URL = "postgres://mike_app:hunter2@db.internal:5432/mike";

/** What an install from before the direct driver has, as hosted ones and Compose ones do. */
const supabaseInstall: NodeJS.ProcessEnv = {
  SUPABASE_URL: "https://project.supabase.test",
  SUPABASE_PUBLISHABLE_KEY: "publishable",
  SUPABASE_SECRET_KEY: "service-role",
};

type Outcome = "supabase" | "postgres" | Record<string, string>;
const DRIVER_INVALID = { DB_DRIVER: "invalid" };
const URL_MISSING = { MIKE_DATABASE_URL: "missing" };
const URL_MALFORMED = { MIKE_DATABASE_URL: "malformed" };

const unset = [undefined, "", "  "];
const direct = ["postgres", " Postgres ", "POSTGRES"];
const supabase = ["supabase", " Supabase "];
const unknown = ["mysql", "postgresql", "pg", "builtin", "true"];
const malformed = ["nonsense", "host=db password=hunter2", "https://mike_app:hunter2@db.internal", "postgres://db.internal/mike"];

const TABLE: [string, (string | undefined)[], (string | undefined)[], Outcome][] = [
  // DB_DRIVER       values     MIKE_DATABASE_URL  outcome
  ["unset, no URL: Supabase", unset, unset, "supabase"],
  ["supabase, no URL: Supabase", supabase, unset, "supabase"],
  ["unset, a URL: direct", unset, [URL, ` ${URL} `], "postgres"],
  ["postgres, a URL: direct", direct, [URL], "postgres"],
  ["supabase, a URL: Supabase, as it says", supabase, [URL, ...malformed], "supabase"],
  ["postgres, no URL: refused", direct, unset, URL_MISSING],
  ["unset, not a usable URL: refused, not Supabase", unset, malformed, URL_MALFORMED],
  ["postgres, not a usable URL: refused", direct, malformed, URL_MALFORMED],
  ["anything else: refused", unknown, [...unset, URL], DRIVER_INVALID],
];

const cases = TABLE.flatMap(([name, drivers, urls, outcome]) =>
  drivers.flatMap((DB_DRIVER) => urls.map((MIKE_DATABASE_URL) => ({ name, DB_DRIVER, MIKE_DATABASE_URL, outcome }))),
);

function reasonsOf(validate: (env: NodeJS.ProcessEnv) => unknown, env: NodeJS.ProcessEnv): Record<string, string> | null {
  try {
    validate(env);
    return null;
  } catch (error) {
    const failure = error as Error & { code: string; configurationReasons: Record<string, string> };
    expect(failure.code).toBe("configuration_invalid");
    // The variable by name, and never what is in it.
    for (const name of Object.keys(failure.configurationReasons)) expect(failure.message).toContain(name);
    expect(JSON.stringify([failure.message, failure])).not.toMatch(/hunter2|db\.internal/);
    return failure.configurationReasons;
  }
}

describe("which database driver a deployment gets", () => {
  it.each(cases)("$name (DB_DRIVER=$DB_DRIVER, MIKE_DATABASE_URL=$MIKE_DATABASE_URL)", ({ DB_DRIVER, MIKE_DATABASE_URL, outcome }) => {
    const env = { ...supabaseInstall, DB_DRIVER, MIKE_DATABASE_URL };
    const refused = typeof outcome === "object" ? outcome : null;
    // The API checks all its settings together.
    expect(reasonsOf(validateRuntimeConfiguration, env)).toEqual(refused);
    // The worker and the skill sync ask for these alone (verifyDatabase in
    // ../index.ts), before they do anything, and are told the same.
    const connects = (settings: NodeJS.ProcessEnv) => databaseDriver(settings) === "postgres" && databaseUrl(settings);
    expect(reasonsOf(connects, env)).toEqual(refused);
    if (refused) return;
    expect(databaseDriver(env)).toBe(outcome);
    if (outcome === "postgres") expect(databaseUrl(env)).toBe(URL);
  });

  it("covers every combination of the two", () => {
    const kinds = { driver: [unset, supabase, direct, unknown], url: [unset, [URL], malformed] };
    for (const drivers of kinds.driver) {
      for (const urls of kinds.url) {
        // What is not a URL matters only to the driver that would use it.
        if (drivers === unknown && urls === malformed) continue;
        for (const DB_DRIVER of drivers) {
          for (const MIKE_DATABASE_URL of urls) {
            expect(cases.filter((row) => row.DB_DRIVER === DB_DRIVER && row.MIKE_DATABASE_URL === MIKE_DATABASE_URL), `${DB_DRIVER} ${MIKE_DATABASE_URL}`).toHaveLength(1);
          }
        }
      }
    }
  });

  it("goes by nothing else a deployment may have set", () => {
    const others: NodeJS.ProcessEnv = {
      ...supabaseInstall,
      // The owner's connection, by every name deployments give it.
      DATABASE_URL: "postgres://postgres:owner@db:5432/postgres",
      POSTGRES_URL: "postgres://postgres:owner@db:5432/postgres",
      POSTGRES_PRISMA_URL: "postgres://postgres:owner@db:5432/postgres",
      MIKE_DATABASE_POOL_MAX: "20",
      MIKE_AUTH_DATABASE_URL: "postgres://mike_auth:x@db:5432/postgres",
      MIKE_ACCOUNTS_DATABASE_URL: "postgres://mike_accounts:x@db:5432/postgres",
      NODE_ENV: "production",
    };
    expect(databaseDriver(others)).toBe("supabase");
    // And sign-in's settings do not turn a direct connection off.
    expect(databaseDriver({ ...others, MIKE_DATABASE_URL: URL })).toBe("postgres");
    expect(databaseDriver({ MIKE_DATABASE_URL: URL })).toBe("postgres");
  });

  it("takes the login requests act on as a sign only where they do", () => {
    const USER_URL = "postgres://mike_user:x@db:5432/postgres";
    // Set early, with the mode off, it changes nothing: an install on Supabase stays there.
    expect(databaseDriver({ ...supabaseInstall, MIKE_USER_DATABASE_URL: USER_URL })).toBe("supabase");
    expect(databaseDriver({ ...supabaseInstall, MIKE_USER_DATABASE_URL: USER_URL, DB_ACCESS_MODE: "service" })).toBe("supabase");
    expect(databaseConfigurationErrors({ DB_DRIVER: "postgres", MIKE_USER_DATABASE_URL: USER_URL })).toEqual([
      "MIKE_DATABASE_URL is required when DB_DRIVER=postgres",
    ]);
    // With it on, an API that runs no workers is given only this login.
    const asUser = { MIKE_USER_DATABASE_URL: USER_URL, DB_ACCESS_MODE: "user" };
    expect(databaseDriver(asUser)).toBe("postgres");
    expect(describeDatabaseDriver(asUser)).toBe("postgres (MIKE_USER_DATABASE_URL is set)");
    expect(databaseConfigurationErrors(asUser)).toEqual([]);
    expect(databaseConfigurationErrors({ ...asUser, MIKE_USER_DATABASE_URL: "not a url" })).toHaveLength(1);
    // Beside the runtime role's, both are read.
    expect(databaseConfigurationErrors({ ...asUser, MIKE_DATABASE_URL: "nor this" })).toHaveLength(1);
    expect(databaseConfigurationErrors({ ...asUser, MIKE_DATABASE_URL: URL })).toEqual([]);
  });

  it("still needs Supabase Auth's settings with either, unless sign-in is built in", () => {
    for (const MIKE_DATABASE_URL of ["", URL]) {
      expect(reasonsOf(validateRuntimeConfiguration, { MIKE_DATABASE_URL })).toEqual({
        SUPABASE_URL: "missing",
        SUPABASE_PUBLISHABLE_KEY: "missing",
        SUPABASE_SECRET_KEY: "missing",
      });
    }
  });

  it("has the roles' own check ask for the URL only where it can be missing", () => {
    for (const role of ["api", "worker", "skill-sync"] as const) {
      expect(missingRoleSecrets(role, supabaseInstall), role).toEqual([]);
      expect(missingRoleSecrets(role, { ...supabaseInstall, MIKE_DATABASE_URL: URL }), role).toEqual([]);
      expect(missingRoleSecrets(role, { ...supabaseInstall, DB_DRIVER: "postgres" }), role).toEqual(["MIKE_DATABASE_URL"]);
    }
  });
});

describe("the line in the startup log", () => {
  it.each<[NodeJS.ProcessEnv, string]>([
    [{}, "supabase (MIKE_DATABASE_URL is not set)"],
    [{ MIKE_DATABASE_URL: URL }, "postgres (MIKE_DATABASE_URL is set)"],
    [{ DB_DRIVER: "Supabase", MIKE_DATABASE_URL: URL }, "supabase (DB_DRIVER)"],
    [{ DB_DRIVER: "postgres", MIKE_DATABASE_URL: URL }, "postgres (DB_DRIVER)"],
  ])("says which driver runs and what chose it, without the value: %j", (env, line) => {
    expect(describeDatabaseDriver(env)).toBe(line);
  });
});
