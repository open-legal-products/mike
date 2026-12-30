import type { Request, Response } from "express";
import { createRequestSupabase } from "../authSession";
import { logEvent } from "../log";
import { verifySignInLogin } from "./builtin/betterAuth";
import { finishMail, unconfirmedAccounts } from "./builtin/links";
import { landFromGoogle, landFromSaml, samlMetadata } from "./builtin/providers";
import { createBuiltinSession } from "./builtin/session";
import { authDriver, sendsAuthMail, signInUrl } from "./driver";
import type { SessionClient } from "./types";

/**
 * Boot check of what the API signs people in with, beyond what the worker needs
 * too (./verify.ts). GoTrue is another service, with its own.
 */
export async function verifySignIn(): Promise<void> {
  // Beside a sign-in process (./driver.ts, signInUrl) that one checks its own.
  if (authDriver() !== "builtin" || signInUrl()) return;
  await verifySignInLogin();
  if (!sendsAuthMail()) return;
  const waiting = await unconfirmedAccounts();
  if (waiting > 0) {
    logEvent("warn", "auth", "accounts cannot log in until the operator confirms them (npm run auth:admin -- list --unconfirmed)", { accounts: waiting });
  }
}

/** For shutdown: resolves once the mail that requests have asked for is on its way, or takes too long. Supabase Auth sends its own. */
export const finishSignInMail = finishMail;

/** Where Google and company logins send browsers back to, for the built-in sign-in. Supabase Auth has addresses of its own. */
export const providerLandings = { google: landFromGoogle, saml: landFromSaml, samlMetadata };

/** This request's session, from the driver `AUTH_DRIVER` names. Kept in server-set HttpOnly cookies. */
export function createSessionClient(req: Request, res: Response): SessionClient {
  return authDriver() === "builtin" ? createBuiltinSession(req, res) : createRequestSupabase(req, res);
}
