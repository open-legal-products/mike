export type BackendOriginFailureCode =
    | "api_base_url_missing"
    | "api_base_url_invalid";

/**
 * API_BASE_URL is unset or unusable: something only whoever runs this server
 * can fix. `code` is what the gateway answers and reports with; the message
 * is for that operator's own log.
 */
export class BackendOriginError extends Error {
    code: BackendOriginFailureCode;

    constructor(code: BackendOriginFailureCode, message: string) {
        super(message);
        this.name = "BackendOriginError";
        this.code = code;
    }
}

/**
 * The Express API's origin as this server reaches it. Read at call time, so
 * a published image honours the API_BASE_URL it is started with.
 */
export function backendOrigin() {
    const configuredUrl = process.env.API_BASE_URL?.trim();
    if (!configuredUrl && process.env.NODE_ENV === "production") {
        throw new BackendOriginError(
            "api_base_url_missing",
            "API_BASE_URL is required at runtime.",
        );
    }

    let backendUrl: URL;
    try {
        backendUrl = new URL(configuredUrl || "http://localhost:3001");
    } catch {
        throw new BackendOriginError(
            "api_base_url_invalid",
            "API_BASE_URL must be a full URL.",
        );
    }
    // An http(s) URL always has a host once it parses, so the scheme check
    // covers that too.
    if (!["http:", "https:"].includes(backendUrl.protocol)) {
        throw new BackendOriginError(
            "api_base_url_invalid",
            "API_BASE_URL must use http or https.",
        );
    }
    // Node's fetch refuses a URL with credentials, and its error quotes them.
    if (backendUrl.username || backendUrl.password) {
        throw new BackendOriginError(
            "api_base_url_invalid",
            "API_BASE_URL must not contain a username or password.",
        );
    }
    // The request path is appended to this value: after a query or a
    // fragment it would land there instead of in the path.
    if (/[?#]/.test(backendUrl.href)) {
        throw new BackendOriginError(
            "api_base_url_invalid",
            "API_BASE_URL must not contain a query or fragment.",
        );
    }
    return backendUrl.toString().replace(/\/$/, "");
}

/** The configuration fault behind a failed backendOrigin() call, or null. */
export function backendOriginFailureCode(
    error: unknown,
): BackendOriginFailureCode | null {
    return error instanceof BackendOriginError ? error.code : null;
}

/**
 * Say at boot what every /api request is about to fail on. The server still
 * starts: its pages load and tell the visitor the server is not configured,
 * and the variable is read again on each request.
 */
export function warnIfBackendOriginUnusable(
    log: (message: string) => void = console.error,
): void {
    // vercel.json sends /api straight to the api service, so a web service
    // there has no use for API_BASE_URL.
    if (process.env.VERCEL && !process.env.API_BASE_URL?.trim()) return;
    try {
        backendOrigin();
    } catch (error) {
        log(
            `[api-gateway] ${(error as BackendOriginError).message} Every /api request will answer 503 until the frontend server is started with API_BASE_URL set to the backend's origin, for example API_BASE_URL=http://localhost:3001 (docs/troubleshooting.md).`,
        );
    }
}
