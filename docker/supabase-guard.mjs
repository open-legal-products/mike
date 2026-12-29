// Exit non-zero unless the bundled Supabase has a JWT secret of its own and
// the two keys the backend sends are signed with it. docker-compose.yml
// starts `db`, `auth` and `rest` only after this exits 0.
//
//   SUPABASE_JWT_SECRET       what Postgres, Auth and PostgREST verify tokens with
//   SUPABASE_SECRET_KEY       the service_role key the backend and skill-sync send
//   SUPABASE_PUBLISHABLE_KEY  the anon key the backend sends
//
// PostgREST accepts any token signed with the secret. With a secret
// Supabase publishes, as this stack once hardcoded, anyone who can reach
// the gateway signs a service_role token for themselves and reads and writes
// every table, past row-level security. The key checks catch a key copied from
// another install, a demo key left beside a new secret, or the two keys
// swapped: the stack would otherwise start and then fail every request.
//
// `npm run setup:secrets` (scripts/lib/local-secrets.sh) writes all three to
// the compose-root .env, and runs this to check a value it kept. It fills in
// only a value that is missing or published, so each problem below names the
// change that fixes it: a value of the operator's own has to be corrected or
// deleted first. Self-contained on purpose, like storage-guard.mjs: a
// compose file from this checkout may run a published backend image from an
// earlier release. Never prints a value.

import { createHmac, timingSafeEqual } from "node:crypto";

// The JWT secrets Supabase publishes: the CLI's, which this stack once
// hardcoded, and the one in its self-hosting template (docker/.env.example).
// Keep in step with scripts/lib/local-secrets.sh.
const PUBLISHED_SECRETS = new Set([
  "super-secret-jwt-token-with-at-least-32-characters-long",
  "your-super-secret-jwt-token-with-at-least-32-characters-long",
]);
// PostgREST and Auth refuse a shorter HS256 secret.
const MIN_SECRET_LENGTH = 32;

// An install on plain Postgres (docker-compose.yml) runs nothing of Supabase's.
if (process.env.MIKE_POSTGRES_IMAGE?.trim()) process.exit(0);

const secret = process.env.SUPABASE_JWT_SECRET ?? "";

const SETUP = "run npm run setup:secrets";

function secretProblem() {
  if (!secret.trim()) return `SUPABASE_JWT_SECRET is not set: ${SETUP}`;
  if (PUBLISHED_SECRETS.has(secret)) {
    return `SUPABASE_JWT_SECRET is a demo secret Supabase publishes, so anyone could sign a service_role token: ${SETUP}`;
  }
  if (secret.length < MIN_SECRET_LENGTH) {
    return `SUPABASE_JWT_SECRET must contain at least ${MIN_SECRET_LENGTH} characters: delete it and both keys, then ${SETUP}`;
  }
  return null;
}

function decode(part) {
  return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
}

function keyProblem(name, role) {
  const token = process.env[name]?.trim() ?? "";
  if (!token) return `${name} is not set: ${SETUP}`;
  const replace = `delete it, then ${SETUP} to sign a new one`;
  const parts = token.split(".");
  if (parts.length !== 3) return `${name} is not a JWT: ${replace}`;
  let header;
  let payload;
  try {
    header = decode(parts[0]);
    payload = decode(parts[1]);
  } catch {
    return `${name} is not a JWT: ${replace}`;
  }
  if (header?.alg !== "HS256") return `${name} is not an HS256 JWT: ${replace}`;
  const expected = createHmac("sha256", secret)
    .update(`${parts[0]}.${parts[1]}`)
    .digest();
  const actual = Buffer.from(parts[2], "base64url");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    return `${name} is not signed with SUPABASE_JWT_SECRET: set SUPABASE_JWT_SECRET to the secret that signed it, or ${replace}`;
  }
  if (payload?.role !== role) return `${name} is not a ${role} key: ${replace}`;
  if (typeof payload.exp === "number" && payload.exp * 1000 <= Date.now()) {
    return `${name} has expired: ${replace}`;
  }
  return null;
}

const secretIssue = secretProblem();
const problems = secretIssue
  ? [secretIssue]
  : [
      keyProblem("SUPABASE_SECRET_KEY", "service_role"),
      keyProblem("SUPABASE_PUBLISHABLE_KEY", "anon"),
    ].filter(Boolean);

if (problems.length > 0) {
  console.error(
    `supabase-guard: ${problems.join("; ")}. The values are in the ` +
      "compose-root .env; after changing them, run docker compose up again. " +
      "See docs/deployment.md, \"The bundled Supabase's JWT secret\".",
  );
  process.exit(1);
}
