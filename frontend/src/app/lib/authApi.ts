import { BACKEND_REPORTING_OWNER } from "@mike/client";
import {
    markErrorHandled,
    reportApiFailure,
    reportNetworkFailure,
} from "@/app/lib/errorReporting";
import {
    reportedUpstreamMessage,
    type Operation,
} from "@mike/client";

export interface AuthUser {
    id: string;
    email: string;
    pendingEmail: string | null;
    createdWithGoogle: boolean;
    /** Signed up by email and has not chosen a password yet. */
    passwordPending?: boolean;
    /** False when this deployment sends no mail; absent otherwise. */
    emailLinks?: false;
    /**
     * True where Mike signs people in itself: a new password, email address or
     * authenticator then takes the current password. Absent otherwise.
     */
    currentPasswordRequired?: true;
}

export interface MfaFactor {
    id: string;
    friendly_name?: string | null;
    factor_type: string;
    status?: string;
}

export class AuthApiError extends Error {
    status: number;
    code: string | null;
    /**
     * The id the API stamped on this request. Support cannot find an auth
     * failure in the logs without it, and `describeError` reads it straight
     * off the error, so it has to be carried here the way `MikeApiError`
     * carries it.
     */
    requestId: string | null;
    reportingOwner?: typeof BACKEND_REPORTING_OWNER;

    constructor(
        status: number,
        code: string | null,
        message: string,
        requestId: string | null = null,
        reportingOwner?: typeof BACKEND_REPORTING_OWNER,
    ) {
        super(message);
        this.name = "AuthApiError";
        this.status = status;
        this.code = code;
        this.requestId = requestId;
        this.reportingOwner = reportingOwner;
    }
}

/**
 * `report: false` marks a failure handled instead of sending it: a caller
 * retrying the same request (AuthContext's session check during an outage)
 * reports the first failure of its streak, not every attempt.
 */
async function authRequest<T>(
    operation: Operation,
    path: string,
    init?: RequestInit,
    { report = true }: { report?: boolean } = {},
): Promise<T> {
    const url = `/api/auth${path}`;
    const method = init?.method ?? "GET";
    let response: Response;
    try {
        response = await fetch(url, {
            ...init,
            credentials: "include",
            cache: "no-store",
            headers: {
                ...(init?.body ? { "Content-Type": "application/json" } : {}),
                ...(init?.headers as Record<string, string> | undefined),
            },
        });
    } catch (error) {
        // Same rule as mikeApi: a request that never got a response is one
        // "API unreachable" event per outage, never one per auth screen. An
        // abort is the caller's doing, not an outage.
        if (!report) markErrorHandled(error);
        else if (!init?.signal?.aborted) {
            reportNetworkFailure(error, { method, url });
        }
        throw error;
    }
    if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as {
            code?: unknown;
            detail?: unknown;
            request_id?: unknown;
            reporting_owner?: unknown;
        };
        const code = typeof body.code === "string" ? body.code : null;
        // Mirrors mikeApi.toApiError: the body wins, the header is the
        // fallback for a response that carried no JSON id.
        const requestId =
            typeof body.request_id === "string" && body.request_id
                ? body.request_id
                : response.headers.get("x-request-id");
        const error = new AuthApiError(
            response.status,
            code,
            (code && reportedUpstreamMessage(code)) ??
                (response.status < 500 && typeof body.detail === "string"
                    ? body.detail
                    : "Authentication could not be completed."),
            requestId,
            body.reporting_owner === BACKEND_REPORTING_OWNER ? BACKEND_REPORTING_OWNER : undefined,
        );
        // A 4xx is the auth server's intentional answer (wrong password, a
        // spent link); a 5xx is a fault, reported under the same request id
        // the backend attached to its own event, unless the backend or the
        // gateway explicitly claims ownership in the response.
        if (!report) markErrorHandled(error);
        else if (response.status >= 500) {
            reportApiFailure({
                operation,
                path: url,
                status: response.status,
                code,
                requestId,
                method,
                error,
                reportingOwner: error.reportingOwner,
            });
        }
        throw error;
    }
    if (response.status === 204) return undefined as T;
    return response.json() as Promise<T>;
}

export async function getAuthSession(
    options: { report?: boolean } = {},
): Promise<AuthUser | null> {
    try {
        return (
            await authRequest<{ user: AuthUser }>("auth.session", "/session", undefined, options)
        ).user;
    } catch (error) {
        if (error instanceof AuthApiError && error.status === 401) return null;
        throw error;
    }
}

export async function login(email: string, password: string) {
    return authRequest<{ user: AuthUser }>("auth.signin", "/login", {
        method: "POST",
        body: JSON.stringify({ email, password }),
    });
}

/**
 * Start a sign-up. It takes no password: the mailed link lands on
 * /signup/password, where whoever opened it chooses one.
 */
export async function signup(email: string) {
    return authRequest<{
        user: AuthUser;
        requiresEmailConfirmation: boolean;
    }>("auth.signup", "/signup", {
        method: "POST",
        body: JSON.stringify({ email }),
    });
}

/**
 * What a link is for that this deployment's own sign-in mailed. (Supabase
 * Auth's come through exchangeAuthCode.) The link works once, and is used by
 * these alone, never by opening its page.
 */
export async function confirmSignup(token: string, password: string) {
    return authRequest<{ user: AuthUser }>("auth.signup", "/signup/confirm", {
        method: "POST",
        body: JSON.stringify({ token, password }),
    });
}

/** Signs nobody in, and everybody out who was. */
export async function confirmPasswordReset(token: string, password: string) {
    return authRequest<void>("auth.signin", "/password-reset/confirm", {
        method: "POST",
        body: JSON.stringify({ token, password }),
    });
}

/** Only while logged in to the account that asked for the change. */
export async function confirmEmailChange(token: string) {
    return authRequest<{ user: AuthUser }>("auth.session", "/email/confirm", {
        method: "POST",
        body: JSON.stringify({ token }),
    });
}

/** Which sign-in routes this deployment offers, and whether it still needs its first account. */
export interface SignInOptions {
    google: boolean;
    sso: boolean;
    setupRequired: boolean;
    /** False while email sign-up cannot work on this deployment (no email configured). */
    signup: boolean;
    /**
     * False when this deployment never sends mail, so whoever runs it creates
     * accounts and resets forgotten passwords; absent otherwise.
     */
    emailLinks?: false;
}

/**
 * Bounded: the login page holds its provider buttons back until this
 * answers, so a hung request must fall back to showing them (see
 * useSignInOptions) rather than leave them missing.
 */
export async function getSignInOptions() {
    return authRequest<SignInOptions>("auth.options", "/options", {
        signal: AbortSignal.timeout(8_000),
    });
}

/** First-run setup: create this deployment's first account and sign it in. */
export async function setupFirstAccount(email: string, password: string) {
    return authRequest<{ user: AuthUser }>("auth.setup", "/setup", {
        method: "POST",
        body: JSON.stringify({ email, password }),
    });
}

export async function startGoogleOAuth(next: string) {
    return authRequest<{ url: string }>("auth.signin", "/oauth", {
        method: "POST",
        body: JSON.stringify({ provider: "google", next }),
    });
}

export function startSso(next: string, email: string) {
    return authRequest<{ url: string }>("auth.signin", "/oauth", {
        method: "POST",
        body: JSON.stringify({ provider: "sso", next, email }),
    });
}

export async function exchangeAuthCode(code: string) {
    return authRequest<{ user: AuthUser }>("auth.signin", "/exchange", {
        method: "POST",
        body: JSON.stringify({ code }),
    });
}

export async function requestPasswordReset(email: string) {
    return authRequest<void>("auth.signin", "/password-reset", {
        method: "POST",
        body: JSON.stringify({ email }),
    });
}

export async function logout(scope: "local" | "global" = "local") {
    return authRequest<void>("auth.session", "/logout", {
        method: "POST",
        body: JSON.stringify({ scope }),
    });
}

/** `currentPassword`: see `AuthUser.currentPasswordRequired`. */
export async function updateAuthEmail(email: string, next: string, currentPassword?: string) {
    return authRequest<{ user: AuthUser }>("auth.session", "/email", {
        method: "PATCH",
        body: JSON.stringify({ email, next, currentPassword }),
    });
}

/** `currentPassword`: see `AuthUser.currentPasswordRequired`. */
export async function updateAuthPassword(password: string, signOut = false, currentPassword?: string) {
    // sessionsRevoked is sent only when signOut was asked for: false means the
    // password changed but Auth could not end the account's other sessions.
    return authRequest<{ user: AuthUser; sessionsRevoked?: boolean }>("auth.session", "/password", {
        method: "PATCH",
        body: JSON.stringify({ password, signOut, currentPassword }),
    });
}

export function listMfaFactors() {
    return authRequest<{ all: MfaFactor[]; totp: MfaFactor[] }>("auth.mfa", "/mfa/factors");
}

export function getMfaAssurance() {
    return authRequest<{
        currentLevel: string | null;
        nextLevel: string | null;
    }>("auth.mfa", "/mfa/assurance");
}

export function enrollMfa(friendlyName: string, currentPassword?: string) {
    return authRequest<{
        id: string;
        totp: { qr_code: string; secret: string };
    }>("auth.mfa", "/mfa/enroll", {
        method: "POST",
        body: JSON.stringify({ friendlyName, currentPassword }),
    });
}

export function challengeMfa(factorId: string) {
    return authRequest<{ id: string }>("auth.mfa", "/mfa/challenge", {
        method: "POST",
        body: JSON.stringify({ factorId }),
    });
}

export function verifyMfa(factorId: string, challengeId: string, code: string) {
    return authRequest<unknown>("auth.mfa", "/mfa/verify", {
        method: "POST",
        body: JSON.stringify({ factorId, challengeId, code }),
    });
}

export function challengeAndVerifyMfa(factorId: string, code: string) {
    return authRequest<unknown>("auth.mfa", "/mfa/challenge-and-verify", {
        method: "POST",
        body: JSON.stringify({ factorId, code }),
    });
}

export function unenrollMfa(factorId: string) {
    return authRequest<unknown>(
        "auth.mfa",
        `/mfa/factors/${encodeURIComponent(factorId)}`,
        {
            method: "DELETE",
        },
    );
}

export function clearLegacyBrowserAuthStorage() {
    if (typeof window === "undefined") return;
    for (const storage of [window.localStorage, window.sessionStorage]) {
        for (let index = storage.length - 1; index >= 0; index -= 1) {
            const key = storage.key(index);
            if (key && /(?:^|-)auth-token(?:$|-)|supabase.*auth/i.test(key)) {
                storage.removeItem(key);
            }
        }
    }
}
