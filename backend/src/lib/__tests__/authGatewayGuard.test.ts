import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  AUTH_GATEWAY_STALE,
  composePublicListener,
  enforceAuthGatewayRules,
  evaluateAuthGatewayProbe,
  probeAuthGateway,
} from "../authGatewayGuard";

const compose = { SUPABASE_URL: "http://gateway:8001" } as NodeJS.ProcessEnv;
const enforcing = { ...compose, AUTH_GATEWAY_GUARD: "enforce" } as NodeJS.ProcessEnv;
const NGINX_404 = "<html><head><title>404 Not Found</title></head></html>";
const AUTH_400 =
  '{"code":400,"error_code":"validation_failed","msg":"missing email or phone"}';

const answering = (status: number, body: string) =>
  vi.fn(async () => new Response(body, { status })) as unknown as typeof fetch;
const noSleep = async () => undefined;

describe("auth gateway boot guard", () => {
  it("probes the published listener for every released Compose wiring", () => {
    // 2.2.0 and later: the backend uses the internal listener.
    expect(composePublicListener(compose)).toBe("http://gateway:8000");
    // 2.1.0: one listener, which the backend used and Compose published.
    expect(composePublicListener({ SUPABASE_URL: "http://gateway:8000/" })).toBe(
      "http://gateway:8000",
    );
    for (const url of [
      "https://project.supabase.co",
      "http://127.0.0.1:54321",
      "https://gateway:8001",
      "http://gateway:9999",
      "http://gateway.example.com:8001",
      "not a url",
      "",
    ]) {
      expect(composePublicListener({ SUPABASE_URL: url })).toBeNull();
    }
  });

  it("reads the gateway's own 404 as closed", () => {
    expect(evaluateAuthGatewayProbe(404, NGINX_404)).toEqual({ status: "ok" });
    expect(evaluateAuthGatewayProbe(404, "")).toEqual({ status: "ok" });
  });

  it("reads only the 400 Auth itself writes as exposed", () => {
    // The pinned GoTrue (v2.189.0), as observed on a running stack.
    expect(evaluateAuthGatewayProbe(400, AUTH_400)).toEqual({ status: "exposed" });
  });

  // The probe recognises one release's answer. Every Compose file that has
  // shipped this gateway pins that release; when the pin moves, check what
  // the new one answers an empty password sign-in and update the guard.
  it("is written against the Auth release Compose pins", () => {
    const composeFile = readFileSync(
      path.resolve(__dirname, "../../../../docker-compose.yml"),
      "utf8",
    );
    expect(composeFile).toContain("image: supabase/gotrue:v2.189.0");
  });

  it("does not treat a gateway or proxy that refuses the path its own way as exposed", () => {
    for (const [status, body] of [
      [403, "<html>403 Forbidden</html>"],
      [403, '{"msg":"Forbidden"}'],
      [403, '{"code":403,"error_code":"forbidden","msg":"Forbidden"}'],
      [405, "<html>405 Not Allowed</html>"],
      [429, "<html>429 Too Many Requests</html>"],
      [429, '{"code":429,"error_code":"over_request_rate_limit","msg":"x"}'],
      [401, '{"message":"No API key found in request"}'],
      // A gateway that explicitly denies the grant, in OAuth's error format.
      [400, '{"error":"unsupported_grant_type","error_description":"Password grant disabled"}'],
      [400, '{"error":"invalid_request","error_description":"x"}'],
      [400, '{"code":400,"error_code":"unsupported_grant_type","msg":"Password grant disabled"}'],
      [400, '{"code":400,"error_code":"validation_failed","msg":"grant disabled"}'],
      [400, '{"msg":"Bad request"}'],
      [400, '{"message":"Bad request"}'],
      [400, "[]"],
      [502, "<html>502 Bad Gateway</html>"],
      [503, '{"msg":"Service unavailable"}'],
      [503, AUTH_400],
      [302, ""],
    ] as const) {
      expect(evaluateAuthGatewayProbe(status, body).status).toBe("inconclusive");
    }
    // The gateway's 404 is closed whatever its body says.
    expect(evaluateAuthGatewayProbe(404, '{"msg":"Not found"}')).toEqual({ status: "ok" });
  });

  it("asks the public listener for the password grant, without credentials", async () => {
    const fetchImpl = answering(404, NGINX_404);
    expect(await probeAuthGateway(compose, { fetchImpl })).toEqual({ status: "ok" });
    const [url, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(url).toBe("http://gateway:8000/auth/v1/token?grant_type=password");
    expect(init.method).toBe("POST");
    expect(init.body).toBe("{}");
    expect(JSON.stringify(init.headers)).not.toMatch(/authorization|apikey/i);
  });

  it("makes no request for other deployments or when switched off", async () => {
    const fetchImpl = answering(400, AUTH_400);
    expect(
      await probeAuthGateway({ SUPABASE_URL: "https://project.supabase.co" }, { fetchImpl }),
    ).toEqual({ status: "not-applicable" });
    expect(
      await probeAuthGateway({ ...compose, AUTH_GATEWAY_GUARD: "off" }, { fetchImpl }),
    ).toEqual({ status: "not-applicable" });
    // docker-compose.yml gives a new install the same address, and runs no gateway.
    expect(
      await probeAuthGateway({ ...compose, AUTH_DRIVER: "builtin" }, { fetchImpl }),
    ).toEqual({ status: "not-applicable" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("by default reports a stale gateway and starts, as the deployment did before the upgrade", async () => {
    for (const env of [
      { ...compose, NODE_ENV: "production" },
      { ...compose, NODE_ENV: "development", FRONTEND_URL: "http://localhost:3000" },
      // An image-only upgrade from 2.1.0.
      { SUPABASE_URL: "http://gateway:8000", NODE_ENV: "production" },
      { ...compose, AUTH_GATEWAY_GUARD: "something-else" },
    ] as NodeJS.ProcessEnv[]) {
      const refuse = vi.fn();
      const warn = vi.fn();
      const schedule = vi.fn();
      const verdict = await enforceAuthGatewayRules({
        env,
        refuse,
        warn,
        schedule,
        fetchImpl: answering(400, AUTH_400),
      });
      expect(verdict).toEqual({ status: "exposed" });
      expect(refuse).not.toHaveBeenCalled();
      expect(schedule).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain(AUTH_GATEWAY_STALE);
      expect(warn.mock.calls[0][0]).toContain("AUTH_GATEWAY_GUARD=enforce");
      expect(warn.mock.calls[0][0]).toContain("AUTH_GATEWAY_GUARD=off");
    }
  });

  it("refuses to start beside a stale gateway when told to enforce, whatever the application's URLs say", async () => {
    for (const env of [
      { ...enforcing, NODE_ENV: "production" },
      // 2.2.0's defaults: development, localhost URLs, gateway published on
      // every interface. The backend cannot see that binding.
      { ...enforcing, NODE_ENV: "development", FRONTEND_URL: "http://localhost:3000" },
      // An image-only upgrade from 2.1.0.
      { SUPABASE_URL: "http://gateway:8000", AUTH_GATEWAY_GUARD: " Enforce " },
    ] as NodeJS.ProcessEnv[]) {
      const refuse = vi.fn();
      await enforceAuthGatewayRules({ env, refuse, fetchImpl: answering(400, AUTH_400) });
      expect(refuse).toHaveBeenCalledTimes(1);
      const error = refuse.mock.calls[0][0] as Error & { code?: string };
      expect(error.message).toContain(AUTH_GATEWAY_STALE);
      // A static code: repeated refusals are one boot failure to report.
      expect(error.code).toBe("auth_gateway_stale_rules");
    }
  });

  it("starts beside a current gateway without scheduling anything", async () => {
    const refuse = vi.fn();
    const schedule = vi.fn();
    const verdict = await enforceAuthGatewayRules({
      env: compose,
      refuse,
      schedule,
      fetchImpl: answering(404, NGINX_404),
    });
    expect(verdict).toEqual({ status: "ok" });
    expect(refuse).not.toHaveBeenCalled();
    expect(schedule).not.toHaveBeenCalled();
  });

  it("starts when a protected custom gateway answers 403, and keeps checking", async () => {
    const refuse = vi.fn();
    const warn = vi.fn();
    const schedule = vi.fn();
    const verdict = await enforceAuthGatewayRules({
      env: { ...enforcing, NODE_ENV: "production" },
      refuse,
      warn,
      schedule,
      sleep: noSleep,
      fetchImpl: answering(403, "<html>403 Forbidden</html>"),
    });
    expect(verdict.status).toBe("inconclusive");
    expect(refuse).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(schedule).toHaveBeenCalledTimes(1);
  });

  it("finds a stale gateway whose Auth was down at boot once Auth recovers", async () => {
    // Boot: the old gateway forwards, Auth is not up yet (502). Later: Auth
    // answers, and the forwarding shows.
    let authUp = false;
    const fetchImpl = vi.fn(async () =>
      authUp
        ? new Response(AUTH_400, { status: 400 })
        : new Response("<html>502 Bad Gateway</html>", { status: 502 }),
    ) as unknown as typeof fetch;
    const refuse = vi.fn();
    const pending: Array<() => void> = [];
    const schedule = (run: () => void) => void pending.push(run);

    await enforceAuthGatewayRules({
      env: enforcing,
      refuse,
      warn: () => undefined,
      schedule,
      sleep: noSleep,
      fetchImpl,
    });
    expect(refuse).not.toHaveBeenCalled();
    expect(pending).toHaveLength(1);

    // Still down: asked again later.
    pending.shift()!();
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    expect(refuse).not.toHaveBeenCalled();

    authUp = true;
    pending.shift()!();
    await vi.waitFor(() => expect(refuse).toHaveBeenCalledTimes(1));
    expect(pending).toHaveLength(0);
  });

  it("never stops a deployment whose proxy denies the path in JSON, at boot or later", async () => {
    for (const [status, body] of [
      [403, '{"msg":"Forbidden"}'],
      [400, '{"error":"unsupported_grant_type","error_description":"Password grant disabled"}'],
    ] as const) {
      const refuse = vi.fn();
      const refuseWhileServing = vi.fn();
      const pending: Array<() => void> = [];
      await enforceAuthGatewayRules({
        env: { ...enforcing, NODE_ENV: "production" },
        refuse,
        refuseWhileServing,
        warn: () => undefined,
        schedule: (run) => void pending.push(run),
        sleep: noSleep,
        fetchImpl: answering(status, body),
      });
      pending.shift()!();
      await vi.waitFor(() => expect(pending).toHaveLength(1));
      expect(refuse).not.toHaveBeenCalled();
      expect(refuseWhileServing).not.toHaveBeenCalled();
    }
  });

  it("stops a serving process through the drain path, not the boot path", async () => {
    let authUp = false;
    const fetchImpl = vi.fn(async () =>
      authUp ? new Response(AUTH_400, { status: 400 }) : new Response("", { status: 502 }),
    ) as unknown as typeof fetch;
    const refuse = vi.fn();
    const refuseWhileServing = vi.fn();
    const pending: Array<() => void> = [];
    await enforceAuthGatewayRules({
      env: enforcing,
      refuse,
      refuseWhileServing,
      warn: () => undefined,
      schedule: (run) => void pending.push(run),
      sleep: noSleep,
      fetchImpl,
    });
    authUp = true;
    pending.shift()!();
    await vi.waitFor(() => expect(refuseWhileServing).toHaveBeenCalledTimes(1));
    expect(refuse).not.toHaveBeenCalled();
  });

  it("only reports a stale gateway found later, unless told to enforce", async () => {
    let authUp = false;
    const fetchImpl = vi.fn(async () =>
      authUp ? new Response(AUTH_400, { status: 400 }) : new Response("", { status: 502 }),
    ) as unknown as typeof fetch;
    const refuse = vi.fn();
    const refuseWhileServing = vi.fn();
    const warn = vi.fn();
    const pending: Array<() => void> = [];
    await enforceAuthGatewayRules({
      env: compose,
      refuse,
      refuseWhileServing,
      warn,
      schedule: (run) => void pending.push(run),
      sleep: noSleep,
      fetchImpl,
    });
    authUp = true;
    pending.shift()!();
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(2));
    expect(warn.mock.calls[1][0]).toContain(AUTH_GATEWAY_STALE);
    expect(refuse).not.toHaveBeenCalled();
    expect(refuseWhileServing).not.toHaveBeenCalled();
    expect(pending).toHaveLength(0);
  });

  it("stops rechecking once the gateway proves it is current", async () => {
    let current = false;
    const fetchImpl = vi.fn(async () =>
      current
        ? new Response(NGINX_404, { status: 404 })
        : new Response("", { status: 503 }),
    ) as unknown as typeof fetch;
    const refuse = vi.fn();
    const pending: Array<() => void> = [];
    await enforceAuthGatewayRules({
      env: compose,
      refuse,
      warn: () => undefined,
      schedule: (run) => void pending.push(run),
      sleep: noSleep,
      fetchImpl,
    });
    current = true;
    const calls = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls.length;
    pending.shift()!();
    await vi.waitFor(() =>
      expect((fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBe(calls + 1),
    );
    await Promise.resolve();
    expect(pending).toHaveLength(0);
    expect(refuse).not.toHaveBeenCalled();
  });

  it("names what to update and why", () => {
    expect(AUTH_GATEWAY_STALE).toContain("whole checkout");
    expect(AUTH_GATEWAY_STALE).toContain("MIKE_IMAGE_TAG");
    expect(AUTH_GATEWAY_STALE).toContain("GHSA-mrp8-6g43-2mx3");
  });
});
