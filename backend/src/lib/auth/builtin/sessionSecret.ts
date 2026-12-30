import { askAsNobody } from "../../db/userLogin";
import { authSessionMaxMs } from "../../runtimeConfig";
import { sealedToken } from "./betterAuth";

/**
 * Boot check, for a process that signs people in where requests act as their
 * user on the direct driver: the database seals a session token itself to
 * find its session (authz.begin_request), with the secret its owner
 * registered. If that is not the secret this process seals with, every
 * session it begins is unknown to the database on its first request.
 */
export async function verifySessionSecret(): Promise<void> {
  const [row] = await askAsNobody("select authz.session_secret_is($1) as same", [sealedToken("mike-session-secret-probe")]);
  if (row?.same === true) return verifySessionMaxAge();
  throw Object.assign(
    new Error(
      "The database does not have this AUTH_SESSION_SECRET registered, so it could not tell whose a session is. Run backend/scripts/migrate.sh session-secret as the database's owner, with the same AUTH_SESSION_SECRET (docs/deployment.md, \"On plain Postgres\")",
    ),
    { code: "configuration_invalid", configurationFields: ["AUTH_SESSION_SECRET"], configurationReasons: { AUTH_SESSION_SECRET: "invalid" } },
  );
}

/**
 * The same for how old a session may get: the database ends sessions by the
 * number its owner registered, not by this process's AUTH_SESSION_MAX_DAYS,
 * so the two have to be one number or people are logged out at another age
 * than the deployment says.
 */
async function verifySessionMaxAge(): Promise<void> {
  const [row] = await askAsNobody("select authz.session_max_seconds() as seconds", []);
  const wanted = Math.round(authSessionMaxMs() / 1000);
  if (Number(row?.seconds) === wanted) return;
  throw Object.assign(
    new Error(
      `The database ends a session after ${Math.round(Number(row?.seconds) / 86_400)} days and AUTH_SESSION_MAX_DAYS here says ${wanted / 86_400}. Run backend/scripts/migrate.sh session-secret as the database's owner, with the same AUTH_SESSION_MAX_DAYS this process has`,
    ),
    { code: "configuration_invalid", configurationFields: ["AUTH_SESSION_MAX_DAYS"], configurationReasons: { AUTH_SESSION_MAX_DAYS: "invalid" } },
  );
}
