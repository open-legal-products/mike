import { defineLogin } from "../../db";
import { accountsDatabaseUrl } from "../../runtimeConfig";
import type { AdminAuth } from "../types";
import { answer, refused, result } from "./errors";
import { hashPassword } from "./operator";
import type { BuiltinUser } from "./users";

/**
 * Account administration for the built-in driver: finding an account, and
 * deleting one that asked for it, as a database login that can do only that. The worker loads
 * this, and may not load the code that signs people in or its login (./betterAuth.ts).
 */
const login = defineLogin(
  {
    variable: "MIKE_ACCOUNTS_DATABASE_URL",
    login: "mike_accounts",
    data: false,
    signIn: [
      "builtin_auth_get_user", "builtin_auth_request_deletion", "builtin_auth_deletion_requested", "builtin_auth_delete_user",
      "builtin_auth_first_account", "builtin_auth_create_first_account",
    ],
  },
  // Now and then, by a job or a settings page.
  () => ({ connectionString: accountsDatabaseUrl(), poolMax: 2 }),
);

/** Boot check that the login can do that, and nothing else. */
export const verifyAccountsLogin = () => login.verify();

/** The same login's handle, for the one question an API without the runtime role's connection asks at boot (../verify.ts). */
export const accountsLoginDb = () => login.db();

/**
 * It can create one account, the deployment's first, and tell whether there is
 * one. Any other is made by signing up, or by the database's owner (npm run
 * auth:admin), so nothing that reaches the running backend can make them.
 */
export function builtinAdminAuth(): AdminAuth {
  return {
    async createUser({ email, password }) {
      const { error } = await answer(async () => {
        const hash = await hashPassword(password);
        const id = await result<string | null>(login.db().rpc("builtin_auth_create_first_account", { p_email: email, p_password_hash: hash }));
        if (!id) throw refused(403, "signup_disabled", "Only the first account is created here");
      });
      return { error };
    },
    async listUsers() {
      const { data, error } = await answer(() => result<string | null>(login.db().rpc("builtin_auth_first_account", {})));
      return { data: { users: data ? [{ id: data }] : [] }, error };
    },
    async getUserById(userId) {
      const { data, error } = await answer(async () => {
        const user = await result<BuiltinUser | null>(login.db().rpc("builtin_auth_get_user", { p_user_id: userId }));
        if (!user) throw refused(404, "user_not_found", "User not found");
        return user;
      });
      return { data: { user: data }, error };
    },
    deletionRequests: {
      record: (userId) => login.db().rpc("builtin_auth_request_deletion", { p_user_id: userId }),
      verify: ({ userId, jobId }) =>
        result<{ email: string | null } | null>(login.db().rpc("builtin_auth_deletion_requested", { p_user_id: userId, p_job_id: jobId })),
    },
    // Refused by the database for an account that has not asked.
    async deleteUser(userId) {
      const { error } = await answer(async () => {
        const deleted = await result<boolean>(login.db().rpc("builtin_auth_delete_user", { p_user_id: userId }));
        // Callers retrying a deletion take "not found" for success.
        if (!deleted) throw refused(404, "user_not_found", "User not found");
      });
      return { error };
    },
  };
}
