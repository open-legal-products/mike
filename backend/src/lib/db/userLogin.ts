import { authDriver } from "../auth/driver";
import { databasePoolMax, userDatabaseUrl } from "./driver";
import { defineLogin, type Login } from "./index";
import type { Identity } from "./postgres";
import { USER_LOGIN } from "./postgres/userLogin";
import type { Db } from "./types";

/**
 * The login a request's statements run on where requests act as their user
 * on the direct driver (DB_ACCESS_MODE=user). Row-level security stays on for
 * it, and it reaches a row only after the database has looked up the
 * credential a statement comes with (authz.begin_request).
 *
 * Only the API is given it, so nothing a worker loads may load this
 * (roleSecrets.contract.test.ts).
 */
let declared: Login | null = null;
// Declared by the first caller, which the boot check is: the settings have
// been validated by then, and the sign-in's own logins are checked after it.
const login = (): Login =>
  (declared ??= defineLogin(
    { ...USER_LOGIN, signIn: authDriver() === "builtin" ? [] : null },
    () => ({ connectionString: userDatabaseUrl(), poolMax: databasePoolMax(), rowSecurity: true }),
  ));

/** Boot check that the login is that, and can be nothing more. */
export const verifyUserLogin = () => login().verify();

/**
 * The handle of one signed-in user's request. Nothing here says who the user
 * is: `identity` is the caller's own credential, which the database looks up
 * for every statement, and row-level security decides what that user gets.
 */
export function createUserDirectDb(identity: Identity): Db {
  return login().as(identity);
}

/**
 * One question put as `authenticated` with nobody signed in, for a startup
 * check: all such a caller is answered is what the database says of itself.
 */
export async function askAsNobody(text: string, values: readonly string[]): Promise<Record<string, unknown>[]> {
  const client = await login().lend();
  let left = false;
  try {
    await client.query("begin read only");
    await client.query("set local role authenticated");
    const { rows } = await client.query(text, [...values]);
    await client.query("rollback");
    left = true;
    return rows as Record<string, unknown>[];
  } finally {
    // One still in the transaction is closed, not handed to the next caller.
    client.release(left ? undefined : true);
  }
}
