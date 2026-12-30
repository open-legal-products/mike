// The broker's database client: the publishable key, one user's access token
// and the backend's gate header, so every question the broker asks is
// answered about that user and nobody else.
//
// The same client lib/userDb.ts builds for the API (createUserSupabase).
// It is built here rather than imported because lib/userDb.ts also loads
// lib/supabase.ts and lib/runtimeConfig.ts, which read SUPABASE_SECRET_KEY:
// the storage-broker role must not be able to load any code that reads the
// database secret key (src/__tests__/roleSecrets.contract.test.ts proves it).
//
// Where the data is reached directly (MIKE_USER_DATABASE_URL), the broker
// has the login requests act on instead, and hands the database the caller's
// credential with every question (authz.begin_request). That login reads
// nothing by itself, so the broker still cannot ask about anybody whose
// credential the API has not presented.

import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { openPostgresDb, type Identity, type PostgresDb } from "../db/postgres";
import { USER_LOGIN } from "../db/postgres/userLogin";

/** The header authz.check_request() looks for; equal to GATE_HEADER in lib/userDb.ts. */
export const BROKER_GATE_HEADER = "x-mike-backend";

const GATE_SECRET_MIN_LENGTH = 32;

export type BrokerDatabaseConfiguration = {
  url: string;
  publishableKey: string;
  gateSecret: string;
};

/** Read and check the broker's database settings. Throws naming what is missing. */
export function brokerDatabaseConfiguration(
  env: NodeJS.ProcessEnv = process.env,
): BrokerDatabaseConfiguration {
  const url = env.SUPABASE_URL?.trim() ?? "";
  const publishableKey =
    env.SUPABASE_PUBLISHABLE_KEY?.trim() || env.SUPABASE_ANON_KEY?.trim() || "";
  const gateSecret = env.SUPABASE_GATE_SECRET?.trim() ?? "";
  const problems: string[] = [];
  if (!url) problems.push("SUPABASE_URL is required");
  if (!publishableKey) {
    problems.push("SUPABASE_PUBLISHABLE_KEY (or SUPABASE_ANON_KEY) is required");
  }
  if (gateSecret.length < GATE_SECRET_MIN_LENGTH) {
    problems.push(
      `SUPABASE_GATE_SECRET must contain at least ${GATE_SECRET_MIN_LENGTH} characters`,
    );
  }
  if (problems.length > 0) {
    throw new Error(`The storage broker cannot start:\n- ${problems.join("\n- ")}`);
  }
  return { url, publishableKey, gateSecret };
}

/** A client acting as the user whose `token` it carries. */
export function createBrokerUserClient(
  config: BrokerDatabaseConfiguration,
  token: string,
): SupabaseClient {
  if (!token) throw new Error("createBrokerUserClient requires an access token");
  return createClient(config.url, config.publishableKey, {
    accessToken: async () => token,
    global: { headers: { [BROKER_GATE_HEADER]: config.gateSecret } },
  });
}

/** The broker's settings where it asks the database directly. Null where it goes through the data API. */
export function brokerDirectDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  return env.MIKE_USER_DATABASE_URL?.trim() || null;
}

/**
 * Which kind of credential the API presented. A Supabase Auth access token is
 * a JWT, three parts with dots between; a session of the backend's own sign-in
 * arrives as the database keeps it (lib/auth/credential.ts), which has none.
 * Saying it wrongly gains nothing: the database looks either up itself.
 */
export function brokerIdentity(token: string): Identity {
  return token.includes(".")
    ? { scheme: "jwt", credential: token }
    : { scheme: "session", credential: token };
}

/** The login the broker's questions are asked on. Verify it before serving. */
export function openBrokerDirectDatabase(connectionString: string): PostgresDb {
  // Whose sign-in the database has is not the broker's to check: it never signs anybody in.
  return openPostgresDb({ connectionString, rowSecurity: true }, { ...USER_LOGIN, signIn: null });
}

/** A handle acting as the user whose credential `token` is. */
export function createBrokerDirectClient(database: PostgresDb, token: string) {
  if (!token) throw new Error("createBrokerDirectClient requires a credential");
  return database.as(brokerIdentity(token));
}
