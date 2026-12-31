// The one account of a local install, and the app's own sign-in to it.
//
// The backend keeps a person's work under an account, as it does everywhere
// else. Here there is one person and nobody to sign in to, so the app makes
// the account on the first start and signs in to it on every start, with
// credentials it mints itself (./secrets.js). No page ever asks for them.
//
// `request` is a fetch whose cookies are the window's own (Electron's
// session.fetch), so the session the backend answers with is the one every
// tab then carries.

/**
 * @param {(url: string, init?: object) => Promise<{ status: number }>} request
 * @param {{ origin: string, email: string, password: string }} account
 * @returns {Promise<"signed-in" | "created" | "already">}
 */
async function signInLocally(request, { origin, email, password }) {
  const current = await request(`${origin}/api/auth/session`, { credentials: "include" });
  if (current.status === 200) return "already";

  const send = (path) => request(`${origin}/api${path}`, {
    method: "POST",
    credentials: "include",
    // The backend takes a change of session only from its own web app.
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({ email, password }),
  });
  // The first start: nobody has an account yet, and this makes the only one.
  const setup = await send("/auth/setup");
  if (setup.status === 201) return "created";
  if (setup.status !== 409) throw new Error(`Mike's local account could not be made (${setup.status})`);
  const login = await send("/auth/login");
  if (login.status !== 200) throw new Error(`Mike's local account could not be opened (${login.status})`);
  return "signed-in";
}

/** Pages that exist only to sign somebody in: none of them is in the desktop app. */
const SIGN_IN_PATHS = new Set(["/login", "/signup", "/setup", "/verify-mfa", "/forgot-password", "/reset-password"]);

/** Whether a page the window is about to show is one that asks who you are. */
function asksToSignIn(url, origin) {
  try {
    const parsed = new URL(url);
    if (parsed.origin !== origin) return false;
    const [first] = parsed.pathname.split("/").filter(Boolean);
    return SIGN_IN_PATHS.has(`/${first ?? ""}`);
  } catch {
    return false;
  }
}

/**
 * Where a sign-in page was going to send the person afterwards: its `next`
 * path when that is inside the app, else `home`.
 */
function afterSignIn(url, origin, home) {
  try {
    const next = new URL(url).searchParams.get("next");
    if (next && next.startsWith("/") && !next.startsWith("//")) {
      const target = new URL(next, origin);
      if (target.origin === origin && !asksToSignIn(target.href, origin)) return target.href;
    }
  } catch { /* fall through */ }
  return new URL(home, origin).href;
}

module.exports = { signInLocally, asksToSignIn, afterSignIn };
