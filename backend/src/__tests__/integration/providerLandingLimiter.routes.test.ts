import request from "supertest";
import { expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.TRUST_PROXY_HOPS = "1";
  process.env.FRONTEND_URL = "https://app.example.test";
  process.env.RATE_LIMIT_AUTH_FLOW_MAX = "2";
});

import { app } from "../../app";

// Google and company logins send a person's browser here. Past the limit it still
// has to end at a page, and what it used up is not taken from the next sign-in.
it("sends a browser past the limit to a page that says so, and counts apart from starting to sign in", async () => {
  const land = () => request(app).get("/auth/callback/google?state=a&code=b").set("X-Forwarded-For", "203.0.113.9");
  for (let n = 0; n < 2; n += 1) expect((await land()).headers.location ?? "").not.toContain("over_request_rate_limit");
  const { status, headers } = await land();
  expect(status).toBe(303);
  const page = new URL(headers.location);
  expect(page.origin + page.pathname).toBe("https://app.example.test/auth/callback");
  expect(page.searchParams.get("error_code")).toBe("over_request_rate_limit");
  const start = await request(app).post("/auth/exchange").set({ "X-Forwarded-For": "203.0.113.9", Origin: "https://app.example.test" }).send({});
  expect(start.status).toBe(400);
});
