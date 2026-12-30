// The bundled Compose Supabase must never run with a JWT secret anyone
// knows. PostgREST and Auth accept any token signed with it, so Supabase's
// published demo secret, which docker-compose.yml once hardcoded, let anyone
// who reached the gateway sign a service_role token and read every table.
// docker/supabase-guard.mjs refuses such a stack before the database starts;
// scripts/lib/supabase-keys.mjs signs the keys `npm run setup:secrets` writes.
import { spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

const repoRoot = path.resolve(__dirname, "../../..");
const GUARD = path.join(repoRoot, "docker/supabase-guard.mjs");
const SIGNER = path.join(repoRoot, "scripts/lib/supabase-keys.mjs");

const DEMO_SECRET = "super-secret-jwt-token-with-at-least-32-characters-long";
const DEMO_SERVICE_ROLE_KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU";
const SECRET = "a".repeat(64);
const OTHER_SECRET = "b".repeat(64);

function run(script: string, env: Record<string, string>, args: string[] = []) {
  return spawnSync(process.execPath, [script, ...args], {
    env: { PATH: process.env.PATH ?? "", ...env },
    encoding: "utf8",
  });
}

function sign(role: string, secret = SECRET): string {
  const result = run(SIGNER, { SUPABASE_JWT_SECRET: secret }, [role]);
  expect(result.status).toBe(0);
  return result.stdout.trim();
}

function guard(env: Record<string, string>) {
  return run(GUARD, env);
}

/** An HS256 JWT with an arbitrary payload, for the cases the signer never makes. */
function jwt(payload: object, secret = SECRET): string {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned = `${part({ alg: "HS256", typ: "JWT" })}.${part(payload)}`;
  return `${unsigned}.${createHmac("sha256", secret).update(unsigned).digest("base64url")}`;
}

describe("scripts/lib/supabase-keys.mjs", () => {
  it("signs a key for the role it is asked for, valid for years", () => {
    const [, payload] = sign("service_role").split(".");
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    expect(claims.role).toBe("service_role");
    // Not a demo key: the backend refuses `iss: supabase-demo` on public hosts.
    expect(claims.iss).toBe("supabase");
    expect(claims.exp - claims.iat).toBeGreaterThan(9 * 365 * 86400);
  });

  it("refuses a short secret and an unknown role, and reads no argument as the secret", () => {
    expect(run(SIGNER, { SUPABASE_JWT_SECRET: "short" }, ["anon"]).status).not.toBe(0);
    expect(run(SIGNER, { SUPABASE_JWT_SECRET: SECRET }, ["admin"]).status).not.toBe(0);
    expect(run(SIGNER, {}, ["anon", SECRET]).status).not.toBe(0);
  });
});

describe("docker/supabase-guard.mjs", () => {
  const valid = () => ({
    SUPABASE_JWT_SECRET: SECRET,
    SUPABASE_SECRET_KEY: sign("service_role"),
    SUPABASE_PUBLISHABLE_KEY: sign("anon"),
  });

  it("lets a stack with its own secret and matching keys start", () => {
    const result = guard(valid());
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
  });

  // null removes the variable, as an unset name in the compose-root .env does.
  // Each refusal names the change that fixes it. setup:secrets fills in only
  // what is missing or published, so a value of the operator's own that it
  // would keep has to be deleted first; telling them only to run it again
  // would leave the stack refused.
  const SETUP = "run npm run setup:secrets";
  const REPLACE = `delete it, then ${SETUP} to sign a new one`;
  const SIGNED_BY = `set SUPABASE_JWT_SECRET to the secret that signed it, or ${REPLACE}`;
  it.each<[string, Record<string, string | null>, string, string]>([
    ["no secret", { SUPABASE_JWT_SECRET: null }, "SUPABASE_JWT_SECRET is not set", SETUP],
    ["a blank secret", { SUPABASE_JWT_SECRET: "   " }, "SUPABASE_JWT_SECRET is not set", SETUP],
    ["the demo secret", { SUPABASE_JWT_SECRET: DEMO_SECRET }, "demo secret Supabase publishes, so anyone could sign a service_role token", SETUP],
    ["the self-hosting template's secret", { SUPABASE_JWT_SECRET: `your-${DEMO_SECRET}` }, "demo secret Supabase publishes, so anyone could sign a service_role token", SETUP],
    ["a short secret", { SUPABASE_JWT_SECRET: "x".repeat(31) }, "at least 32 characters", `delete it and both keys, then ${SETUP}`],
    ["no service key", { SUPABASE_SECRET_KEY: "" }, "SUPABASE_SECRET_KEY is not set", SETUP],
    ["the demo service key", { SUPABASE_SECRET_KEY: DEMO_SERVICE_ROLE_KEY }, "SUPABASE_SECRET_KEY is not signed with SUPABASE_JWT_SECRET", SIGNED_BY],
    ["a key from another install", { SUPABASE_PUBLISHABLE_KEY: jwt({ role: "anon" }, OTHER_SECRET) }, "SUPABASE_PUBLISHABLE_KEY is not signed with SUPABASE_JWT_SECRET", SIGNED_BY],
    ["swapped keys", { SUPABASE_SECRET_KEY: jwt({ role: "anon" }) }, "SUPABASE_SECRET_KEY is not a service_role key", REPLACE],
    ["an expired key", { SUPABASE_PUBLISHABLE_KEY: jwt({ role: "anon", exp: 1 }) }, "SUPABASE_PUBLISHABLE_KEY has expired", REPLACE],
    ["not a JWT", { SUPABASE_SECRET_KEY: "service-role-key" }, "SUPABASE_SECRET_KEY is not a JWT", REPLACE],
  ])("refuses %s, naming the fix", (_name, overrides, reason, fix) => {
    const env: Record<string, string> = valid();
    for (const [key, value] of Object.entries(overrides)) {
      if (value === null) delete env[key];
      else env[key] = value;
    }
    const result = guard(env);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${reason}: ${fix}`);
    // Name the variable, never echo the credential.
    expect(result.stderr).not.toContain(SECRET);
    expect(result.stderr).not.toContain("eyJ");
  });
});

describe("Compose", () => {
  const raw = readFileSync(path.join(repoRoot, "docker-compose.yml"), "utf8");
  const compose = parseYaml(raw, { merge: true }) as {
    services: Record<
      string,
      {
        environment?: Record<string, string> | string[];
        depends_on?: Record<string, { condition: string }>;
        volumes?: string[];
        entrypoint?: string[];
        network_mode?: string;
        env_file?: unknown;
      }
    >;
  };

  function env(service: string): Record<string, string> {
    const value = compose.services[service].environment ?? {};
    if (!Array.isArray(value)) return value;
    return Object.fromEntries(value.map((entry) => {
      const at = entry.indexOf("=");
      return [entry.slice(0, at), entry.slice(at + 1)];
    }));
  }

  it("carries no Supabase secret or key of its own", () => {
    expect(raw).not.toContain(DEMO_SECRET);
    expect(raw).not.toMatch(/eyJ[A-Za-z0-9_-]+\.eyJ/);
  });

  it("gives Postgres, Auth and PostgREST the install's own secret", () => {
    expect(env("db").JWT_SECRET).toBe("${SUPABASE_JWT_SECRET:-}");
    expect(env("auth").GOTRUE_JWT_SECRET).toBe("${SUPABASE_JWT_SECRET:-}");
    expect(env("rest").PGRST_JWT_SECRET).toBe("${SUPABASE_JWT_SECRET:-}");
    for (const service of ["backend", "skill-sync"]) {
      expect(env(service).SUPABASE_SECRET_KEY).toBe("${SUPABASE_SECRET_KEY:-}");
    }
    expect(env("backend").SUPABASE_PUBLISHABLE_KEY).toBe("${SUPABASE_PUBLISHABLE_KEY:-}");
  });

  it("starts nothing that verifies tokens before the guard passes", () => {
    for (const service of ["db", "auth", "rest"]) {
      expect(compose.services[service].depends_on?.["supabase-guard"]?.condition).toBe(
        "service_completed_successfully",
      );
    }
    const guardService = compose.services["supabase-guard"];
    expect(guardService.entrypoint).toEqual(["node", "/supabase-guard.mjs"]);
    expect(guardService.volumes).toContain("./docker/supabase-guard.mjs:/supabase-guard.mjs:ro");
    expect(guardService.network_mode).toBe("none");
    expect(guardService.env_file).toBeUndefined();
    expect(env("supabase-guard")).toEqual({
      MIKE_POSTGRES_IMAGE: "${MIKE_POSTGRES_IMAGE:-}",
      SUPABASE_JWT_SECRET: "${SUPABASE_JWT_SECRET:-}",
      SUPABASE_SECRET_KEY: "${SUPABASE_SECRET_KEY:-}",
      SUPABASE_PUBLISHABLE_KEY: "${SUPABASE_PUBLISHABLE_KEY:-}",
    });
  });
});

describe("the section the guard and setup:secrets point to", () => {
  it("exists in docs/deployment.md under the title they quote", () => {
    const title = "The bundled Supabase's JWT secret";
    const deployment = readFileSync(path.join(repoRoot, "docs/deployment.md"), "utf8");
    expect(deployment.split("\n")).toContain(`### ${title}`);
    for (const file of ["docker/supabase-guard.mjs", "scripts/lib/local-secrets.sh"]) {
      expect(readFileSync(path.join(repoRoot, file), "utf8").replace(/\n#\s*/g, " ")).toContain(title);
    }
  });
});
