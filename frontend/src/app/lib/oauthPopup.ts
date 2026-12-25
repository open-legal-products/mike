import { UserVisibleError } from "@mike/client";

/** What a sign-in popup's last page posts to the window that opened it. */
export interface OAuthPopupMessage {
    type: string;
    success: boolean;
    /** Which item the sign-in was for, when the page says. */
    agentId?: string;
    /** A sentence for the person when sign-in failed. */
    detail?: string;
}

export interface OAuthPopupOptions {
    /** Window name, so a second attempt reuses the same popup. */
    popupName: string;
    /** Asks the server for the authorization URL. */
    start: () => Promise<{ authorizationUrl: string; callbackOrigin: string }>;
    /** The `type` the callback page posts, e.g. `a2a_oauth_result`. */
    messageType: string;
    /** When set, a message naming another `agentId` is ignored. */
    agentId?: string;
    /**
     * Reads whether the server now holds the sign-in. Polled because identity
     * providers that send `Cross-Origin-Opener-Policy` sever `window.opener`,
     * so the callback's message may never arrive.
     */
    isSignedIn: () => Promise<boolean>;
    /** Aborting rejects with an `AbortError`, which is not shown as a failure. */
    signal?: AbortSignal;
}

/** As long as the server keeps a sign-in it started (ten minutes). */
export const OAUTH_POPUP_TIMEOUT_MS = 10 * 60 * 1000;
const FAST_POLL_MS = 1500;
const SLOW_POLL_MS = 5000;
const FAST_POLL_FOR_MS = 60_000;

const POPUP_FEATURES = "popup,width=560,height=720,menubar=no,toolbar=no,location=no,status=no";

function abortError(): DOMException {
    return new DOMException("Sign-in was cancelled.", "AbortError");
}

function closeQuietly(popup: Window) {
    try {
        popup.close();
    } catch {
        // A popup severed by COOP may refuse to be closed; it closes itself.
    }
}

/**
 * Sign in at another service in a popup and resolve once the server holds
 * the sign-in.
 *
 * Call it straight from a click handler: the popup is opened before the
 * first `await`, so browsers treat it as user-initiated. A blocked popup
 * fails before the server is asked to start anything. If the start call
 * fails, the blank popup is closed and the error rethrown. The wait ends on
 * a success message from `callbackOrigin`, on `isSignedIn()` turning true
 * (polled every 1.5 s for the first minute, then every 5 s), on a failure
 * message, on `signal` aborting, or after ten minutes. Aborting and the ten
 * minutes also apply while the start call is pending.
 */
export async function signInWithPopup(options: OAuthPopupOptions): Promise<void> {
    const popup = window.open("about:blank", options.popupName, POPUP_FEATURES);
    if (!popup) {
        throw new UserVisibleError(
            "Your browser blocked the sign-in window. Allow pop-ups for Mike, then try again.",
            { kind: "validation", retryable: true },
        );
    }
    const { signal } = options;
    let stopInterrupts!: () => void;
    // Rejects on cancellation or after ten minutes, from the first moment.
    const interrupted = new Promise<never>((_resolve, reject) => {
        const onAbort = () => reject(abortError());
        const timeout = window.setTimeout(
            () =>
                reject(
                    new UserVisibleError("Sign-in took too long. Try again.", {
                        kind: "timeout",
                        retryable: true,
                    }),
                ),
            OAUTH_POPUP_TIMEOUT_MS,
        );
        signal?.addEventListener("abort", onAbort);
        stopInterrupts = () => {
            window.clearTimeout(timeout);
            signal?.removeEventListener("abort", onAbort);
        };
        if (signal?.aborted) onAbort();
    });
    // Whichever wait is current handles it; this only marks it handled.
    interrupted.catch(() => undefined);
    try {
        const started = await Promise.race([options.start(), interrupted]);
        // Cancelled as the start call finished: never show the sign-in page.
        if (signal?.aborted) throw abortError();
        popup.location.href = started.authorizationUrl;
        await waitForSignIn(options, new URL(started.callbackOrigin).origin, interrupted);
    } finally {
        stopInterrupts();
        closeQuietly(popup);
    }
}

function waitForSignIn(
    options: OAuthPopupOptions,
    expectedOrigin: string,
    interrupted: Promise<never>,
): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        let settled = false;
        let pollTimer = 0;
        const pollStarted = Date.now();

        const finish = (action: () => void) => {
            if (settled) return;
            settled = true;
            window.clearTimeout(pollTimer);
            window.removeEventListener("message", onMessage);
            action();
        };

        // Chained rather than an interval, so a slow read never stacks requests.
        const scheduleNextPoll = () => {
            const delay = Date.now() - pollStarted < FAST_POLL_FOR_MS ? FAST_POLL_MS : SLOW_POLL_MS;
            pollTimer = window.setTimeout(runPoll, delay);
        };
        const runPoll = () => {
            options
                .isSignedIn()
                .then((signedIn) => {
                    if (settled) return;
                    if (signedIn) finish(resolve);
                    else scheduleNextPoll();
                })
                .catch(() => {
                    // A failed read is not a failed sign-in; keep waiting.
                    if (!settled) scheduleNextPoll();
                });
        };

        function onMessage(event: MessageEvent<Partial<OAuthPopupMessage> | null>) {
            if (event.origin !== expectedOrigin) return;
            const data = event.data;
            if (!data || data.type !== options.messageType) return;
            if (options.agentId && data.agentId && data.agentId !== options.agentId) return;
            if (data.success) {
                finish(resolve);
                return;
            }
            const detail = typeof data.detail === "string" && data.detail.trim() ? data.detail : null;
            finish(() =>
                reject(
                    new UserVisibleError(detail ?? "Sign-in didn't finish. Try again.", {
                        kind: "validation",
                        retryable: true,
                    }),
                ),
            );
        }

        window.addEventListener("message", onMessage);
        interrupted.catch((error: unknown) => finish(() => reject(error)));
        scheduleNextPoll();
    });
}
