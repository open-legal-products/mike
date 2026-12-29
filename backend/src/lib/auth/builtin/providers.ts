import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { logEvent } from "../../log";
import { ask } from "./betterAuth";
import { refused } from "./errors";

/**
 * Signing in elsewhere: at Google, or at a company's own login (SAML). Better
 * Auth sends the browser there and checks what it comes back with. It comes back
 * to an address of the API's, which need not be the site it left: the web app's,
 * or the Word add-in's. So nobody is signed in there. The browser is sent on to
 * the page it began at with a code, and trades that in (POST /auth/exchange).
 *
 * The code is worth something only to that browser: a secret was left in a
 * cookie of its own when it set out (the proof), and the sign-in is tied to its
 * hash throughout. A link somebody else made cannot sign a visitor in to an
 * account that is not theirs, and a code that leaks is no use.
 */
export type Provider = { google: true } | { domain: string };

/** How long somebody may take at the provider. Better Auth's, for both. */
export const PROVIDER_SECONDS = 10 * 60;
/** How long the code works: the page it is sent to uses it at once. */
const CODE_SECONDS = 2 * 60;

export const newProof = () => randomBytes(32).toString("base64url");
const hashOf = (proof: string) => createHash("sha256").update(proof).digest("base64url");
const codeKey = (code: string) => `sign-in-code:${code}`;

/** Where Better Auth sends the browser when it is done. Nobody goes there: `land` reads it, and where to go instead is in it. */
const outcome = (to: string, proof: string) =>
  ask(async ({ baseURL }) => `${baseURL}/outcome?${new URLSearchParams({ to, proof: hashOf(proof) })}`);

/** Begin, for a browser that holds `proof` and wants to end at `to`. The address to send it to. */
export async function startAt(provider: Provider, to: string, proof: string): Promise<string> {
  const back = await outcome(to, proof);
  const options = { callbackURL: back, errorCallbackURL: back };
  if ("google" in provider) {
    const { url } = await ask(({ auth }) => auth.api.signInSocial({ body: { provider: "google", disableRedirect: true, ...options } }));
    if (!url) throw new Error("Better Auth did not return Google's address");
    return url;
  }
  // By exactly this domain. Better Auth, asked by domain, would take a parent's.
  const providerId = await ask(async ({ kysely }) =>
    (await kysely.selectFrom("sso_providers").select(["provider_id", "domain"]).execute())
      .find(({ domain }) => domain.split(",").includes(provider.domain))?.provider_id);
  if (!providerId) throw refused(404, "sso_provider_not_found", "No company login is set up for this domain");
  const { url } = await ask(({ auth }) => auth.api.signInSSO({ body: { providerId, providerType: "saml", ...options } }));
  return url;
}

/** What went wrong, by what Better Auth or this driver calls it, in the codes the clients know. */
const REASONS: Record<string, string> = {
  access_denied: "access_denied",
  account_not_linked: "email_exists",
  signup_disabled: "signup_disabled",
  provider_email_needs_verification: "provider_email_needs_verification",
  sso_address_not_allowed: "sso_address_not_allowed",
  account_not_confirmed: "account_not_confirmed",
  user_sso_managed: "user_sso_managed",
  state_mismatch: "bad_oauth_state",
  state_not_found: "bad_oauth_state",
  invalid_state: "bad_oauth_state",
  unsolicited_response: "bad_oauth_state",
};

export type Landing = { to: string | null; code: string } | { to: string | null; refusal: string };

/** Take the browser back from a provider: where it is going, and the code it may trade in there, or why not. */
async function land(provider: string, response: Response): Promise<Landing> {
  const location = response.headers.get("location");
  if (!location && response.status >= 500) throw new Error("Better Auth could not finish a sign-in", { cause: { status: response.status } });
  // Without an address it is something it cannot read or accept, which anybody can send.
  const { searchParams } = new URL(location ?? "?error=not_accepted", "http://localhost");
  const [to, proof, error] = ["to", "proof", "error"].map((name) => searchParams.get(name));
  // The session it made goes unused. The browser's own begins when it trades in the code.
  const token = response.headers.get("set-auth-token")?.split(".")[0];
  const user = token
    ? await ask(async ({ internalAdapter }) => {
      const found = await internalAdapter.findSession(token);
      await internalAdapter.deleteSession(token);
      return found?.user;
    })
    : null;
  const reason = error ?? (!to || !proof ? "invalid_state" : !user ? "no_session" : !user.emailVerified ? "account_not_confirmed" : null);
  if (reason) {
    // Google's own word for it can be in there, or whatever a visitor typed.
    logEvent("warn", "auth", "a sign-in at a provider was not taken", { provider, reason: /^[A-Za-z_]{1,64}$/.test(reason) ? reason.toLowerCase() : "other" });
    return { to, refusal: REASONS[reason.toLowerCase()] ?? "bad_oauth_callback" };
  }
  const code = randomBytes(32).toString("base64url");
  await ask(({ internalAdapter }) => internalAdapter.createVerificationValue({
    // It ends with the account's links, by how it begins: a new password or address cancels it.
    identifier: codeKey(code), value: `${user!.id}:${proof}`, expiresAt: new Date(Date.now() + CODE_SECONDS * 1000),
  }));
  return { to, code };
}

export const landFromGoogle = async (query: Record<string, string>): Promise<Landing> =>
  land("google", await ask(({ auth }) => auth.api.callbackOAuth({ method: "GET", params: { id: "google" }, query, headers: new Headers(), asResponse: true })));

/** Signature and digest methods an answer may be signed with: SHA-256 or better. */
const STRONG = /^http:\/\/www\.w3\.org\/2001\/04\/(?:xmldsig-more#(?:rsa|ecdsa)-sha(?:256|384|512)|xmlenc#sha(?:256|512)|xmldsig-more#sha384)$/;

/**
 * What Better Auth does not look at in an answer that is posted: how it was
 * signed (it reads that from an address, which such an answer has none of), and
 * a document type, which SAML has no use for. By the text, so that whatever is
 * written unusually is refused as well.
 */
function wellMade(response: string): boolean {
  const xml = Buffer.from(response, "base64").toString("utf8");
  if (/<!(?:DOCTYPE|ENTITY)/i.test(xml)) return false;
  return [...xml.matchAll(/<(?:[\w.-]+:)?(?:Signature|Digest)Method\b([^>]*)>/g)]
    .every(([, attributes]) => STRONG.test(/\sAlgorithm\s*=\s*["']([^"']*)["']/.exec(attributes)?.[1] ?? ""));
}

export const landFromSaml = async (providerId: string, body: { SAMLResponse: string; RelayState?: string }): Promise<Landing> =>
  land("saml", !wellMade(body.SAMLResponse) ? new Response(null, { status: 400 }) : await ask(({ auth }) => auth.api.acsEndpoint({ method: "POST", params: { providerId }, body, headers: new Headers(), asResponse: true })));

/** What the company's administrator gives its login to know Mike by, or null when there is no such one. */
export async function samlMetadata(providerId: string): Promise<string | null> {
  const known = await ask(({ kysely }) =>
    kysely.selectFrom("sso_providers").select("id").where("provider_id", "=", providerId).executeTakeFirst());
  if (!known) return null;
  const response = await ask(({ auth }) => auth.api.spMetadata({ query: { providerId }, asResponse: true }));
  return response.text();
}

/** Trade in a code: the account it is for. It is looked at first, so that another browser does not use it up. */
export async function accountForCode(code: string, proof: string | null): Promise<string> {
  const read = (found: { value: string; expiresAt: Date } | null) => {
    if (!found || found.expiresAt <= new Date()) throw refused(403, "bad_oauth_state", "The code is spent or too old");
    const [userId, expected] = found.value.split(":");
    const given = Buffer.from(hashOf(proof ?? ""));
    if (!proof || given.length !== expected.length || !timingSafeEqual(given, Buffer.from(expected))) {
      throw refused(403, "bad_oauth_state", "Another browser began this sign-in");
    }
    return userId;
  };
  return ask(async ({ internalAdapter }) => {
    read(await internalAdapter.findVerificationValue(codeKey(code)));
    return read(await internalAdapter.consumeVerificationValue(codeKey(code)));
  });
}
