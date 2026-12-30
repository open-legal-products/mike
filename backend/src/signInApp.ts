import express from "express";
import { envInt } from "./lib/runtimeConfig";
import { handleUnhandledError } from "./middleware/internalErrorResponse";
import { authRouter } from "./modules/auth/auth.routes";
import { makeLimiter, minutes, mountAuthBodyLimits, mountAuthLimits, mountShell } from "./httpShell";

/**
 * The sign-in process's application: the `/auth` routes and nothing else,
 * behind the same shell and the same limits the API puts in front of them
 * (httpShell.ts). The API passes `/auth` on to it (lib/forward.ts).
 */
export const signInApp = express();

mountShell(signInApp);

// A flood backstop, as the API's is; the sign-in routes keep their own.
signInApp.use(makeLimiter({
  name: "sign-in-general",
  windowMs: minutes(envInt("RATE_LIMIT_GENERAL_WINDOW_MINUTES", 15)),
  max: envInt("RATE_LIMIT_GENERAL_MAX", 18000),
}));

mountAuthLimits(signInApp);
// Nothing sent here is large: an address, a password, a code, a link's token.
signInApp.use(express.json({ limit: "1mb", inflate: false }));
mountAuthBodyLimits(signInApp);

signInApp.use("/auth", authRouter);

signInApp.get("/health", (_req, res) => res.json({ ok: true }));

signInApp.use(handleUnhandledError);
