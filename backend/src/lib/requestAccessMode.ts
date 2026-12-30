import { dbAccessMode } from "./dbAccessMode";

/**
 * Whether this process reaches the database as the signed-in user
 * (DB_ACCESS_MODE=user). One answer for the whole process: it is read from
 * the dependency-free dbAccessMode(), not lib/userDb, because the worker
 * loads this too and holds neither the publishable key nor the gate secret.
 */
export function requestsActAsUser(): boolean {
    return dbAccessMode() === "user";
}
