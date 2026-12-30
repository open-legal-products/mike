import type { LoginPurpose } from "./role";

/**
 * The data handle's login, while the accounts are GoTrue's. Apart from the
 * checks in ./role.ts, so that a process which opens another login only (the
 * storage broker) loads nothing that names this one's setting.
 */
export const DATA_LOGIN: LoginPurpose = { variable: "MIKE_DATABASE_URL", login: "mike_app", data: true, signIn: null };
