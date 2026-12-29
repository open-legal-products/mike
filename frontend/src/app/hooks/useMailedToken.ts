import { useEffect, useState } from "react";

/**
 * The link opened last, in this tab's memory only. The page is taken off the
 * screen and put back while the visitor's profile loads, and again for an
 * authenticator code; the address bar no longer has the token by then.
 */
let opened: { page: string; token: string } | null = null;

const tokenInAddressBar = () =>
    new URLSearchParams(window.location.hash.slice(1)).get("token");

/** The token of a mailed link (`#token=…`), taken out of the address bar and the history. */
function takeMailedToken(): string | null {
    const { pathname, search } = window.location;
    const token = tokenInAddressBar();
    if (token !== null) {
        opened = { page: pathname, token };
        window.history.replaceState(
            window.history.state,
            "",
            pathname + search,
        );
    }
    return opened?.page === pathname ? opened.token : null;
}

/**
 * The token of a link that this deployment's own sign-in mailed
 * (AUTH_DRIVER=builtin), for the page it opens to post when the person there
 * has answered it: opening the page uses nothing up. `undefined` until the
 * address bar was read; `null` without one, as with Supabase Auth, whose links
 * come through /auth/callback.
 */
export function useMailedToken(): string | null | undefined {
    const [token, setToken] = useState<string | null | undefined>(undefined);
    useEffect(() => {
        // eslint-disable-next-line react-hooks/set-state-in-effect -- the address bar is read once, after hydration
        setToken(takeMailedToken());
        // Another link opened in the same tab changes only the hash, and would
        // meet the page as the last one left it.
        const startOver = () => {
            if (tokenInAddressBar() !== null) window.location.reload();
        };
        window.addEventListener("hashchange", startOver);
        return () => window.removeEventListener("hashchange", startOver);
    }, []);
    return token;
}
