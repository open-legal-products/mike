import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { authClient } = vi.hoisted(() => {
  process.env.TRUST_PROXY_HOPS = "1";
  process.env.FRONTEND_URL = "https://app.example.test";
  return {
    authClient: {
      auth: { mfa: { verify: vi.fn(), challengeAndVerify: vi.fn() } },
    },
  };
});

vi.mock("../../middleware/auth", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requireAuth: (
    req: { header(name: string): string | undefined },
    res: { locals: Record<string, unknown> },
    next: () => void,
  ) => {
    res.locals.userId = req.header("x-test-user");
    res.locals.authClient = authClient;
    res.locals.authSource = "cookie";
    next();
  },
}));

import { app } from "../../app";

const origin = "https://app.example.test";
const factorId = "11111111-1111-4111-8111-111111111111";
const challengeId = "22222222-2222-4222-8222-222222222222";
const wrongCode = {
  data: null,
  error: { status: 422, code: "mfa_verification_failed", message: "Invalid TOTP code entered" },
};
const rightCode = {
  data: { user: { id: "u", email: "u@example.test" } },
  error: null,
};

let address = 0;
function verify(path: string, userId: string, code = "000000") {
  address += 1;
  return request(app)
    .post(path)
    .set("Origin", origin)
    .set("X-Forwarded-For", `198.51.100.${address % 250}`)
    .set("x-test-user", userId)
    .send({ factorId, challengeId, code });
}

describe.each(["/auth/mfa/verify", "/auth/mfa/challenge-and-verify"])(
  "%s per-user failure budget",
  (path) => {
    const method = path.endsWith("challenge-and-verify") ? "challengeAndVerify" : "verify";
    beforeEach(() => {
      authClient.auth.mfa[method].mockReset();
    });

    it("refuses one user's guesses spread over many addresses once the budget is spent", async () => {
      const victim = `victim-${method}`;
      authClient.auth.mfa[method].mockResolvedValue(wrongCode);
      const statuses: number[] = [];
      for (let attempt = 0; attempt < 30; attempt += 1) {
        statuses.push((await verify(path, victim)).status);
      }

      expect(statuses).toEqual([
        ...Array<number>(10).fill(422),
        ...Array<number>(20).fill(429),
      ]);
      expect(authClient.auth.mfa[method]).toHaveBeenCalledTimes(10);
    });

    it("does not throttle another user", async () => {
      authClient.auth.mfa[method].mockResolvedValue(rightCode);
      const response = await verify(path, `bystander-${method}`, "123456");
      expect(response.status).toBe(200);
    });

    it("lets a correct code through after a few failures", async () => {
      const user = `typo-${method}`;
      authClient.auth.mfa[method].mockResolvedValue(wrongCode);
      for (let attempt = 0; attempt < 3; attempt += 1) {
        expect((await verify(path, user)).status).toBe(422);
      }
      authClient.auth.mfa[method].mockResolvedValue(rightCode);
      expect((await verify(path, user, "123456")).status).toBe(200);
    });

    it("does not spend the budget on an Auth outage or a malformed request", async () => {
      const user = `outage-${method}`;
      authClient.auth.mfa[method].mockResolvedValue({
        data: null,
        error: { status: 503, name: "AuthRetryableFetchError", message: "upstream unavailable" },
      });
      for (let attempt = 0; attempt < 15; attempt += 1) {
        expect((await verify(path, user)).status).toBeGreaterThanOrEqual(500);
      }
      for (let attempt = 0; attempt < 15; attempt += 1) {
        expect((await verify(path, user, "")).status).toBe(400);
      }
      authClient.auth.mfa[method].mockResolvedValue(rightCode);
      expect((await verify(path, user, "123456")).status).toBe(200);
    });
  },
);
