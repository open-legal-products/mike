// Boot-time proof that the bundled Compose gateway is running its current
// rules.
//
// The gateway's rules (supabase/gateway.conf) are files in the operator's
// checkout, not part of this image. Someone who upgrades by changing the
// image tag alone gets new backend code beside an old gateway, and an old
// gateway serves Auth's password grant on its public listener, where the
// per-account limit on failed sign-ins (app.ts) never sees a guess. Nothing
// in a Compose file or a gateway file can warn that operator, because those
// are exactly the files they did not update. This image is the only new code
// that runs, so it asks the gateway what it does: one request to the public
// listener, from inside the Compose network, for the path that must be
// closed.
//
// The request carries no credentials. A current gateway answers 404 itself
// without contacting Auth; an old one forwards it and Auth answers.
//
// Stopping the backend does not close the old gateway. It makes an upgrade
// that left the hole open fail where the operator will see it, with the
// files to update, instead of appearing to succeed.

import { authDriver } from "./auth/driver";

export type AuthGatewayVerdict =
  | { status: "ok" }
  | { status: "not-applicable" }
  | { status: "exposed" }
  | { status: "inconclusive"; detail: string };

/**
 * The gateway addresses released Compose files gave the backend: 2.1.0 had
 * one listener (8000, also the published one), later releases the internal
 * listener (8001). Either way the published listener is port 8000.
 */
const COMPOSE_HOST = "gateway";
const COMPOSE_BACKEND_PORTS = new Set(["8000", "8001"]);
const COMPOSE_PUBLIC_PORT = "8000";
const CLOSED_PATH = "/auth/v1/token?grant_type=password";

export const AUTH_GATEWAY_STALE = [
  "[startup] The Supabase gateway is running old rules: its public listener",
  "still serves Auth's password sign-in (/auth/v1/token), which bypasses the",
  "per-account limit on failed sign-ins (GHSA-mrp8-6g43-2mx3). The gateway's",
  "rules are files in the checkout Compose runs from, not part of this image,",
  "so changing MIKE_IMAGE_TAG alone does not update them. Update the whole",
  "checkout to this release (git pull, or git checkout the release tag):",
  "docker-compose.yml and the supabase/ and docker/ files it mounts belong",
  "together. Then run `docker compose up -d` (docs/deployment.md, \"Running",
  "the published images\").",
].join(" ");

const STALE_WARNED =
  "The backend is starting anyway, so the deployment keeps working as it did before the upgrade. Set AUTH_GATEWAY_GUARD=enforce to refuse to start in this state, or AUTH_GATEWAY_GUARD=off to silence this check if something in front of the gateway already refuses that path.";
const STALE_REFUSED =
  "Refusing to start because AUTH_GATEWAY_GUARD=enforce.";

/**
 * What a stale gateway does to the backend. By default it is reported at
 * every start and the backend runs: an upgrade that changed the image tag
 * alone worked before this check existed, and it still does.
 * AUTH_GATEWAY_GUARD=enforce makes it stop instead; `off` skips the check.
 */
export function authGatewayGuardMode(
  env: NodeJS.ProcessEnv,
): "warn" | "enforce" | "off" {
  const raw = env.AUTH_GATEWAY_GUARD?.trim().toLowerCase();
  return raw === "enforce" || raw === "off" ? raw : "warn";
}

/**
 * The public listener to probe, or null when this backend is not wired the
 * way a bundled Compose file wires it. A hosted Supabase project, the
 * Supabase CLI stack and the desktop app have no such gateway. Nor does a
 * Compose install with the built-in sign-in, though it has the same file.
 */
export function composePublicListener(env: NodeJS.ProcessEnv): string | null {
  const raw = env.SUPABASE_URL?.trim();
  if (!raw || authDriver(env) === "builtin") return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (
    url.protocol !== "http:" ||
    url.hostname !== COMPOSE_HOST ||
    !COMPOSE_BACKEND_PORTS.has(url.port)
  ) {
    return null;
  }
  return `http://${COMPOSE_HOST}:${COMPOSE_PUBLIC_PORT}`;
}

/**
 * What Auth (GoTrue v2.189.0, the release every Compose file with this
 * gateway has pinned) answers a password sign-in that names no account. The
 * match is exact on purpose. A gateway or proxy that refuses the path with
 * an error of its own, even a 400 in OAuth's error format, must not be read
 * as Auth answering: that would stop a deployment that is protected.
 */
const AUTH_VALIDATION = {
  code: 400,
  error_code: "validation_failed",
  msg: "missing email or phone",
} as const;

function isAuthValidationAnswer(body: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const answer = parsed as Record<string, unknown>;
  return (
    answer.code === AUTH_VALIDATION.code &&
    answer.error_code === AUTH_VALIDATION.error_code &&
    answer.msg === AUTH_VALIDATION.msg
  );
}

/**
 * The decision, separated from the request so it can be tested directly.
 *
 * Only the 400 Auth itself writes for this request proves it was forwarded.
 * Everything else that is not the gateway's 404 proves nothing: a 403, 405
 * or 429 from a gateway or proxy that refuses the path its own way, in HTML
 * or JSON, and any 5xx. Stopping a protected deployment on one of those
 * would be worse than the warning an unproven check gets.
 */
export function evaluateAuthGatewayProbe(
  status: number,
  body: string,
): AuthGatewayVerdict {
  if (status === 404) return { status: "ok" };
  if (status === 400 && isAuthValidationAnswer(body)) return { status: "exposed" };
  return { status: "inconclusive", detail: `status ${status}` };
}

type ProbeOptions = {
  fetchImpl?: typeof fetch;
  attempts?: number;
  sleep?: (delayMs: number) => Promise<void>;
  timeoutMs?: number;
};

const wait = (delayMs: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, delayMs));

const MAX_BODY_CHARS = 4_096;

export async function probeAuthGateway(
  env: NodeJS.ProcessEnv = process.env,
  options: ProbeOptions = {},
): Promise<AuthGatewayVerdict> {
  if (authGatewayGuardMode(env) === "off") return { status: "not-applicable" };
  const listener = composePublicListener(env);
  if (!listener) return { status: "not-applicable" };

  const fetchImpl = options.fetchImpl ?? fetch;
  const attempts = Math.max(1, Math.floor(options.attempts ?? 4));
  const sleep = options.sleep ?? wait;
  let verdict: AuthGatewayVerdict = { status: "inconclusive", detail: "not probed" };

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetchImpl(`${listener}${CLOSED_PATH}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
        redirect: "manual",
        signal: AbortSignal.timeout(options.timeoutMs ?? 3_000),
      });
      const body = (await response.text()).slice(0, MAX_BODY_CHARS);
      verdict = evaluateAuthGatewayProbe(response.status, body);
    } catch {
      verdict = { status: "inconclusive", detail: "the gateway did not answer" };
    }
    if (verdict.status !== "inconclusive") return verdict;
    if (attempt < attempts) await sleep(500 * 2 ** (attempt - 1));
  }
  return verdict;
}

/** The error a stale gateway stops the backend with. The code is static, so
 *  repeated refusals are one boot failure to the boot-report marker. */
export function staleAuthGatewayError(): Error {
  return Object.assign(new Error(`${AUTH_GATEWAY_STALE} ${STALE_REFUSED}`), {
    code: "auth_gateway_stale_rules",
  });
}

const RECHECK_BASE_MS = 15_000;
const RECHECK_MAX_MS = 5 * 60_000;

type GuardOptions = ProbeOptions & {
  env?: NodeJS.ProcessEnv;
  /** Stop the process before it binds its port. */
  refuse: (error: Error) => Promise<void> | void;
  /** Stop a process that is already serving, when a later check finds the
   *  stale gateway. Defaults to `refuse`. */
  refuseWhileServing?: (error: Error) => Promise<void> | void;
  warn?: (message: string) => void;
  schedule?: (run: () => void, delayMs: number) => void;
};

/**
 * Boot gate. A stale gateway is reported and, under
 * AUTH_GATEWAY_GUARD=enforce, stops the backend. The decision does not look
 * at the application's URLs: the gateway's own published port decides who
 * can reach it, and this process cannot see that binding. An unanswered
 * probe proves nothing, so it never stops the backend, but it is asked
 * again, less and less often, until the gateway gives an answer: an old
 * gateway whose Auth was briefly down at boot is then still found.
 */
export async function enforceAuthGatewayRules(
  options: GuardOptions,
): Promise<AuthGatewayVerdict> {
  const env = options.env ?? process.env;
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const enforce = authGatewayGuardMode(env) === "enforce";
  const schedule =
    options.schedule ??
    ((run: () => void, delayMs: number) => {
      setTimeout(run, delayMs).unref();
    });
  const stale = async (
    refuse: (error: Error) => Promise<void> | void,
  ): Promise<void> => {
    if (enforce) await refuse(staleAuthGatewayError());
    else warn(`${AUTH_GATEWAY_STALE} ${STALE_WARNED}`);
  };

  const verdict = await probeAuthGateway(env, options);
  if (verdict.status === "exposed") {
    await stale(options.refuse);
    return verdict;
  }
  if (verdict.status !== "inconclusive") return verdict;

  warn(
    `[startup] Could not check the Supabase gateway's public listener (${verdict.detail}); will keep checking. If you upgraded by changing the image tag alone, update the checkout too (docs/deployment.md, "Running the published images").`,
  );
  let delay = RECHECK_BASE_MS;
  const recheck = () => {
    void probeAuthGateway(env, { ...options, attempts: 1 }).then(async (later) => {
      if (later.status === "exposed") {
        await stale(options.refuseWhileServing ?? options.refuse);
        return;
      }
      if (later.status !== "inconclusive") return;
      delay = Math.min(delay * 2, RECHECK_MAX_MS);
      schedule(recheck, delay);
    });
  };
  schedule(recheck, delay);
  return verdict;
}
