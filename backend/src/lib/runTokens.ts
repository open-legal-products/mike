import { createHmac } from "node:crypto";
import type { Db } from "./supabase";
import type { TokenRenewer } from "./sessionToken";

/**
 * Short-lived tokens for server-owned runs.
 *
 * In user mode a run reaches the database with its user's access token,
 * which expires (after an hour by default) while a run may last hours. The
 * backend cannot refresh the user's session for them: the new refresh token
 * could not be handed back to the browser. So a run's token is exchanged
 * instead: while it is still valid, the database is asked, as that user,
 * whether the session still exists (public.run_token_renewable), and only
 * then is a token with the same claims and a short life signed. Signing out
 * or deleting the account stops the chain at the next exchange, and the
 * backend stops exchanging when the run ends (SessionToken.keepFresh). What
 * the run may still touch is decided on each write, as for any request.
 *
 * Signing needs SUPABASE_RUN_TOKEN_SECRET, the project's JWT secret under a
 * name of its own, so that a deployment gives it to the API on purpose.
 * Whoever holds it can sign a token for anyone: it belongs only in a process
 * that already holds the secret key. Without it runs are not renewed.
 */
export const RUN_TOKEN_LIFETIME_SECONDS = 15 * 60;

const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");

/** The signing secret, or null when the deployment has not set one. */
export function runTokenSecret(
    env: NodeJS.ProcessEnv = process.env,
): string | null {
    return env.SUPABASE_RUN_TOKEN_SECRET?.trim() || null;
}

/** `token`'s claims under a new expiry, signed with the project's secret. */
export function signRunToken(
    token: string,
    secret: string,
    nowSeconds: number = Math.floor(Date.now() / 1000),
): string {
    const claims = JSON.parse(
        Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    if (typeof claims.sub !== "string" || claims.role !== "authenticated") {
        throw new Error("only a signed-in user's token can be renewed");
    }
    const body = `${encode({ alg: "HS256", typ: "JWT" })}.${encode({
        ...claims,
        iat: nowSeconds,
        exp: nowSeconds + RUN_TOKEN_LIFETIME_SECONDS,
    })}`;
    const signature = createHmac("sha256", secret)
        .update(body)
        .digest("base64url");
    return `${body}.${signature}`;
}

/**
 * The renewer for a request's token, or null when this deployment cannot
 * sign. `userDb` builds the user's client for a token: the question is put
 * to the database with the token being renewed, so an expired or forged one
 * never gets an answer.
 */
export function runTokenRenewer(
    userDb: (token: string) => Db,
    env: NodeJS.ProcessEnv = process.env,
): TokenRenewer | null {
    const secret = runTokenSecret(env);
    if (!secret) return null;
    return async (current) => {
        const { data, error } = await userDb(current).rpc("run_token_renewable");
        if (error) {
            // PGRST30x: the data API did not accept the token (expired, or
            // not signed by this project). 42501: the request gate refused
            // the account. Neither is worth a retry.
            if (error.code === "42501" || error.code?.startsWith("PGRST30")) {
                return null;
            }
            throw new Error(`run token renewal check failed: ${error.message}`);
        }
        return data === true ? signRunToken(current, secret) : null;
    };
}
