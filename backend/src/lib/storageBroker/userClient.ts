// The broker's database client: one user's own credential, so every question
// it asks is answered about that user. Built here, not imported from
// lib/userDb.ts, which loads code that reads SUPABASE_SECRET_KEY: this role
// may load none (src/__tests__/roleSecrets.contract.test.ts).

import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { databaseIdentity } from "../auth/credential";
import { authDriver } from "../auth/driver";
import { openPostgresDb, type PostgresDb } from "../db/postgres";
import { USER_LOGIN } from "../db/postgres/userLogin";
import { GATE_HEADER, GATE_SECRET_MIN_LENGTH } from "../dbAccessMode";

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
    global: { headers: { [GATE_HEADER]: config.gateSecret } },
  });
}

/** The login the broker asks on directly (MIKE_USER_DATABASE_URL). Null where it goes through the data API. */
export function brokerDirectDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  return env.MIKE_USER_DATABASE_URL?.trim() || null;
}

/** Verify it before serving. */
export function openBrokerDirectDatabase(connectionString: string): PostgresDb {
  // Each credential is named by AUTH_DRIVER: a bad value stops the broker here.
  authDriver();
  // Whose sign-in the database has is not the broker's to check: it never signs anybody in.
  return openPostgresDb({ connectionString, rowSecurity: true }, { ...USER_LOGIN, signIn: null });
}

/**
 * A handle acting as the user whose credential `token` is. Which kind of
 * credential that is comes from AUTH_DRIVER, as for the API
 * (databaseIdentity), never from how the token looks: the caller chooses the
 * token, and must not choose with it how the database verifies it.
 */
export function createBrokerDirectClient(database: PostgresDb, token: string) {
  if (!token) throw new Error("createBrokerDirectClient requires a credential");
  return database.as(databaseIdentity(token));
}
