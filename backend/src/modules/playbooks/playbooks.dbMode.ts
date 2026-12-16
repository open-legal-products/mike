// Whether requests reach the database as the signed-in user. Uses the
// dependency-free reader rather than lib/userDb: the job worker loads this
// module, and lib/userDb carries the user client's configuration, which the
// worker's role does not hold.
import { dbAccessMode } from "../../lib/dbAccessMode";

export function actsAsUser(env: NodeJS.ProcessEnv = process.env): boolean {
  return dbAccessMode(env) === "user";
}
