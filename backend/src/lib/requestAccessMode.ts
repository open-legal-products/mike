import { dbAccessMode, type DbAccessMode } from "./dbAccessMode";
import { currentRequestContext } from "./requestContext";

/**
 * Whether the code running now reaches the database as the signed-in user.
 *
 * Inside a signed-in request it is what requireAuth decided for that request.
 * Anywhere else (the worker, a timer, a route with no signed-in user) it is
 * the process's DB_ACCESS_MODE. Reads the setting through the dependency-free
 * dbAccessMode(), not lib/userDb: shared code the worker also loads asks
 * here, and the worker's environment holds neither the publishable key nor
 * the gate secret that userDb reads.
 *
 * Passing `env` asks about that environment alone, whatever request is on
 * the stack.
 */
export function requestsActAsUser(env?: NodeJS.ProcessEnv): boolean {
    if (env === undefined) {
        const decided = currentRequestContext()?.actsAsUser;
        if (decided !== undefined) return decided;
    }
    return dbAccessMode(env ?? process.env) === "user";
}

/**
 * Chooses the mode for one signed-in request in a deployment that runs both:
 * a rollout that moves accounts to `user` a few at a time. It is asked only
 * when DB_ACCESS_MODE is `service`; with DB_ACCESS_MODE=user every request
 * acts as its user, because the process may hold no secret key to fall back
 * to.
 *
 * Answering `user` needs what DB_ACCESS_MODE=user needs: through Supabase the
 * gate secret registered and set and the publishable key, on the direct driver
 * the login requests act on (MIKE_USER_DATABASE_URL); and the job queue on.
 */
export type RequestAccessModeResolver = (request: {
    userId: string;
}) => DbAccessMode | Promise<DbAccessMode>;

let resolver: RequestAccessModeResolver | null = null;

export function setRequestAccessModeResolver(
    next: RequestAccessModeResolver | null,
): void {
    resolver = next;
}

/** The mode requireAuth gives the request of `userId`. */
export async function resolveRequestAccessMode(
    userId: string,
): Promise<DbAccessMode> {
    if (dbAccessMode() === "user") return "user";
    return resolver ? resolver({ userId }) : "service";
}
