import { randomUUID } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { Request, Response } from "express";
import { Client } from "pg";
import { createAdminAuth } from "../../lib/auth/admin";
import { createAccount } from "../../lib/auth/builtin/operator";
import { createBuiltinSession } from "../../lib/auth/builtin/session";
import { authDriver } from "../../lib/auth/driver";
import { createDb, type Db } from "../../lib/db";
import { databaseDriver, databaseUrl } from "../../lib/db/driver";
import { openPostgresDb } from "../../lib/db/postgres";

/**
 * A running stack, for the *.supabase.test.ts suites. Its settings come from
 * the SUPABASE_TEST_* variables, never from the application's own, so a suite
 * cannot reach a real deployment by accident.
 *
 * The data handle is the one the application uses: supabase-js by default,
 * and node-postgres with DB_DRIVER=postgres. Accounts are GoTrue's, or with
 * AUTH_DRIVER=builtin the application's own. scripts/test-pg-direct-stack.sh
 * runs every suite each of these ways.
 */
const direct = databaseDriver() === "postgres";
const builtin = authDriver() === "builtin";

function testSetting(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} must be set to run this suite against a stack`);
  return value;
}

const sameDatabase = (one: string, other: string): boolean => {
  const [a, b] = [new URL(one), new URL(other)];
  return a.hostname === b.hostname && a.port === b.port && a.pathname === b.pathname;
};

/** Point the application's settings at the test stack, in this test process only. */
function useStack(): void {
  if (builtin) {
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_SECRET_KEY;
  } else {
    process.env.SUPABASE_URL = testSetting("SUPABASE_TEST_URL");
    process.env.SUPABASE_SECRET_KEY = testSetting("SUPABASE_TEST_SERVICE_ROLE_KEY");
  }
  if (direct && !sameDatabase(databaseUrl(), testSetting("SUPABASE_TEST_DB_URL"))) {
    throw new Error("MIKE_DATABASE_URL and SUPABASE_TEST_DB_URL name different databases");
  }
}

/** Also what the API needs to sign people in on this stack. */
export function useStackForSignIn(): void {
  useStack();
  if (!builtin) process.env.SUPABASE_PUBLISHABLE_KEY = testSetting("SUPABASE_TEST_ANON_KEY");
}

/** The data handle the application would use on this stack. It bypasses RLS. */
export function stackDb(): Db {
  useStack();
  return createDb();
}

/**
 * GoTrue's account administration. The application's own interface declares
 * less than a suite needs (the created user, `user_metadata`), so this names
 * the full one that stands behind it.
 */
export function stackAccounts(): SupabaseClient["auth"]["admin"] {
  useStack();
  const accounts = createAdminAuth() as SupabaseClient["auth"]["admin"];
  return builtin ? Object.assign(accounts, { createUser: createBuiltinUser, deleteUser: deleteBuiltinUser }) : accounts;
}

/** What `npm run auth:admin -- create` does, as the owner: the application cannot. Every account it makes has a password. */
const createBuiltinUser: SupabaseClient["auth"]["admin"]["createUser"] = async (account) => {
  const owner = new Client({ connectionString: testSetting("SUPABASE_TEST_DB_URL") });
  await owner.connect();
  try {
    const id = await createAccount(owner, {
      email: account.email!, password: account.password ?? randomUUID(), confirmed: account.email_confirm === true, metadata: account.user_metadata,
    });
    return await createAdminAuth().getUserById(id) as Awaited<ReturnType<SupabaseClient["auth"]["admin"]["createUser"]>>;
  } finally {
    await owner.end();
  }
};

/** As the owner, for a suite to clean up after itself: the application deletes only an account that asked for it. */
const deleteBuiltinUser: SupabaseClient["auth"]["admin"]["deleteUser"] = async (id) => {
  const owner = new Client({ connectionString: testSetting("SUPABASE_TEST_DB_URL") });
  await owner.connect();
  try {
    const { rowCount } = await owner.query("delete from auth.users where id = $1", [id]);
    return { data: { user: null }, error: rowCount ? null : new Error("User not found") } as unknown as
      Awaited<ReturnType<SupabaseClient["auth"]["admin"]["deleteUser"]>>;
  } finally {
    await owner.end();
  }
};

/**
 * The database as someone without the service role reaches it: signed in with
 * `token`, or anonymous. Row-level security and missing grants must stop them.
 *
 * Supabase offers that path through PostgREST. The direct driver has no such
 * path at all, so there the same statements run as the role PostgREST would
 * have taken, which asks the database the same question.
 */
export function stackAsUser(token: string | null): Db {
  if (direct) {
    const url = new URL(testSetting("SUPABASE_TEST_DB_URL"));
    url.searchParams.set("options", `-c role=${token ? "authenticated" : "anon"}`);
    return openPostgresDb({ connectionString: url.toString(), poolMax: 2 }, "unchecked").db;
  }
  const client = createClient(testSetting("SUPABASE_TEST_URL"), testSetting("SUPABASE_TEST_ANON_KEY"), {
    auth: { persistSession: false, autoRefreshToken: false },
    ...(token ? { global: { headers: { Authorization: `Bearer ${token}` } } } : {}),
  });
  return client as unknown as Db;
}

/** Sign in with a password, as the browser does, for an access token. */
export async function stackSignIn(email: string, password: string): Promise<string> {
  if (builtin) {
    // It writes the session to the answer's cookie, which nobody reads here.
    const answer = { headersSent: false, locals: {}, getHeader: () => undefined, setHeader: () => answer };
    const request = { headers: {}, get: () => undefined };
    const { auth } = createBuiltinSession(request as unknown as Request, answer as unknown as Response);
    const { data, error } = await auth.signInWithPassword({ email, password });
    if (error || !data.session) throw error ?? new Error(`No session for ${email}`);
    return data.session.access_token;
  }
  const { auth } = createClient(testSetting("SUPABASE_TEST_URL"), testSetting("SUPABASE_TEST_ANON_KEY"), {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data, error } = await auth.signInWithPassword({ email, password });
  if (error || !data.session) throw error ?? new Error(`No session for ${email}`);
  return data.session.access_token;
}
