import type { LoginPurpose } from "./role";

/**
 * The login a request's statements run on where requests act as their user
 * (DB_ACCESS_MODE=user), while the accounts are GoTrue's. The API has it, and
 * the storage broker, which asks the database what a user may do with an
 * object; no other role loads this (roleSecrets.contract.test.ts).
 */
export const USER_LOGIN: LoginPurpose = { variable: "MIKE_USER_DATABASE_URL", login: "mike_user", data: false, signIn: null, actsAsUser: true };
