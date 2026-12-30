import { askAsNobody } from "../../db/userLogin";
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
  if (row?.same === true) return;
  throw Object.assign(
    new Error(
      "The database does not have this AUTH_SESSION_SECRET registered, so it could not tell whose a session is. Run backend/scripts/migrate.sh session-secret as the database's owner, with the same AUTH_SESSION_SECRET (docs/deployment.md, \"On plain Postgres\")",
    ),
    { code: "configuration_invalid", configurationFields: ["AUTH_SESSION_SECRET"], configurationReasons: { AUTH_SESSION_SECRET: "invalid" } },
  );
}
