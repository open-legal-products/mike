import { databaseConfigurationErrors, databaseDriver } from "../db/driver";
import { dbAccessMode } from "../dbAccessMode";
import { authSessionSecret } from "../runtimeConfig";
import { authDriver } from "./driver";

/**
 * What the sign-in process (src/signIn.ts) cannot start without, beyond the
 * secrets of its role (lib/roleSecrets.ts). It exists for one arrangement:
 * the backend's own sign-in, the database reached directly, and requests
 * acting as their user, so that the rows it needs of a profile it reads as
 * the person who has just signed in and holds no login to Mike's data.
 */
export function signInConfigurationErrors(env: NodeJS.ProcessEnv = process.env): string[] {
  const errors: string[] = [];
  const attempt = (check: () => unknown) => {
    try {
      check();
    } catch (error) {
      errors.push((error as Error).message);
    }
  };
  attempt(() => {
    if (authDriver(env) !== "builtin") errors.push("the sign-in process needs AUTH_DRIVER=builtin: Supabase Auth is a service of its own already");
  });
  attempt(() => {
    if (databaseDriver(env) !== "postgres") errors.push("the sign-in process needs the direct database driver (DB_DRIVER=postgres)");
  });
  let modeOff = false;
  attempt(() => {
    if (dbAccessMode(env) !== "user") {
      modeOff = true;
      errors.push("the sign-in process needs DB_ACCESS_MODE=user: it reads a profile as the person signing in");
    }
  });
  // With the mode off the settings ask for the runtime role's connection,
  // which this role is never given: saying that it is missing would point
  // away from what is wrong.
  if (!modeOff) errors.push(...databaseConfigurationErrors(env));
  attempt(() => authSessionSecret(env));
  if (!/^\d{1,2}$/.test(env.TRUST_PROXY_HOPS?.trim() ?? "")) {
    errors.push("TRUST_PROXY_HOPS is required: 1 where the API passes requests on to this process, which is then the one proxy in front of it");
  }
  return errors;
}

export function validateSignInConfiguration(env: NodeJS.ProcessEnv = process.env): void {
  const errors = signInConfigurationErrors(env);
  if (errors.length === 0) return;
  throw Object.assign(
    new Error(`Invalid sign-in process configuration:\n- ${errors.join("\n- ")}`),
    { code: "configuration_invalid" },
  );
}
