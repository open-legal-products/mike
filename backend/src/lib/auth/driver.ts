import { databaseDriver } from "../db/driver";

/**
 * Which driver signs people in, from `AUTH_DRIVER`: Supabase Auth (GoTrue), or
 * the accounts and sessions this backend keeps in Postgres itself (./builtin).
 *
 * Separate from runtimeConfig.ts for the reason lib/db/driver.ts is: the
 * worker loads this, and may not load the session secret read there.
 */
export type AuthDriver = "supabase" | "builtin";

export function authDriver(env: NodeJS.ProcessEnv = process.env): AuthDriver {
  const driver = env.AUTH_DRIVER?.trim().toLowerCase() || "supabase";
  if (driver === "supabase" || driver === "builtin") return driver;
  throw new Error('AUTH_DRIVER must be "supabase" (the default) or "builtin"');
}

/**
 * Whether this process needs a Supabase project at all. Anything but the
 * built-in driver signs in through one, and STORAGE_DRIVER=supabase keeps
 * files in one.
 */
export function needsSupabaseProject(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.AUTH_DRIVER?.trim().toLowerCase() !== "builtin" || env.STORAGE_DRIVER === "supabase";
}

/**
 * Whether the backend mails links itself, so that people can sign up, reset a
 * forgotten password and change their address: the built-in sign-in, given a
 * mail server. Without one the operator does all of that. SMTP_HOST decides;
 * startup refuses it without the rest (../mail/settings.ts).
 */
export function sendsAuthMail(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.AUTH_DRIVER?.trim().toLowerCase() === "builtin" && Boolean(env.SMTP_HOST?.trim());
}

/**
 * `SIGN_IN_URL`: where the API reaches a sign-in process (src/signIn.ts), or
 * null when it signs people in itself. Counts only with DB_ACCESS_MODE=user,
 * so that turning the mode off takes one setting.
 */
export function signInUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.DB_ACCESS_MODE?.trim().toLowerCase() !== "user") return null;
  return env.SIGN_IN_URL?.trim().replace(/\/+$/, "") || null;
}

/** What is wrong with the setting, for the startup check. An unusable DB_DRIVER is reported by the database's own. */
export function authConfigurationErrors(env: NodeJS.ProcessEnv = process.env): string[] {
  try {
    if (authDriver(env) !== "builtin") return [];
  } catch (error) {
    return [(error as Error).message];
  }
  try {
    if (databaseDriver(env) === "postgres") return [];
  } catch {
    return [];
  }
  return ["AUTH_DRIVER=builtin needs the direct database driver: it keeps its accounts in that database. Set MIKE_DATABASE_URL, and leave DB_DRIVER out or set it to postgres"];
}
