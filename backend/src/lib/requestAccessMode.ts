import { dbAccessMode } from "./dbAccessMode";

/**
 * Whether user requests reach the database as the signed-in user
 * (DB_ACCESS_MODE=user). Reads the setting through the dependency-free
 * dbAccessMode(), not lib/userDb: shared code the worker also loads asks
 * here, and the worker's environment holds neither the publishable key nor
 * the gate secret that userDb reads.
 */
export function requestsActAsUser(env: NodeJS.ProcessEnv = process.env): boolean {
    return dbAccessMode(env) === "user";
}
