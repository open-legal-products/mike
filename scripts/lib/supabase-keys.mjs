// Print a key for the bundled Supabase: an HS256 JWT for ROLE (anon or
// service_role), signed with SUPABASE_JWT_SECRET and valid for ten years.
// scripts/lib/local-secrets.sh runs it for `npm run setup:secrets`;
// docker/supabase-guard.mjs checks what it signs before the stack starts.
//
//   SUPABASE_JWT_SECRET=... node scripts/lib/supabase-keys.mjs service_role
//
// The secret is read from the environment rather than an argument, so it
// never appears in a process list.

import { createHmac } from "node:crypto";

const role = process.argv[2];
if (role !== "anon" && role !== "service_role") {
  console.error("usage: SUPABASE_JWT_SECRET=... node supabase-keys.mjs anon|service_role");
  process.exit(2);
}

const secret = process.env.SUPABASE_JWT_SECRET ?? "";
if (secret.length < 32) {
  console.error("SUPABASE_JWT_SECRET must contain at least 32 characters");
  process.exit(1);
}

const part = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
const now = Math.floor(Date.now() / 1000);
const unsigned = `${part({ alg: "HS256", typ: "JWT" })}.${part({
  iss: "supabase",
  role,
  iat: now,
  exp: now + 10 * 365 * 86400,
})}`;
const signature = createHmac("sha256", secret).update(unsigned).digest("base64url");
process.stdout.write(`${unsigned}.${signature}\n`);
