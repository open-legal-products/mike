import { describe, expect, it } from "vitest";
import express from "express";
import request from "supertest";
import { desktopRefusal, refuseSharingAndOrganizations } from "./desktopSurface";

describe("what the desktop backend refuses", () => {
  it("refuses every organization route", () => {
    for (const path of ["/orgs", "/orgs/", "/orgs/123", "/orgs/123/members", "/ORGS/123/invitations"]) {
      expect(desktopRefusal({ path })).toBe("organizations");
    }
  });

  it("refuses the sharing routes of everything that can be shared", () => {
    for (const path of [
      "/chat/c1/people",
      "/chat/c1/access",
      "/chat/c1/access/someone%40example.com",
      "/chat/c1/leave",
      "/projects/p1/people",
      "/projects/p1/access",
      "/tabular-review/r1/people",
      "/tabular-review/r1/access",
      "/skills/s1/people",
      "/skills/s1/shares",
      "/skills/s1/shares/x",
      "/skills/s1/share",
      "/playbooks/b1/people",
      "/playbooks/b1/shares",
      "/user/invitations",
      "/user/lookup",
    ]) {
      expect(desktopRefusal({ path }), path).toBe("sharing");
    }
  });

  it("lets ordinary requests through", () => {
    for (const path of [
      "/",
      "/health",
      "/chat",
      "/chat/c1",
      // An id that happens to read like a sharing word is still an id.
      "/chat/access",
      "/projects/share",
      "/projects/p1/documents",
      "/projects/p1/memory",
      "/tabular-review/r1/generate",
      "/skills",
      "/playbooks/runs/history",
      "/user/profile",
      "/user/memory",
      "/organizer",
      "/download/signed/abc",
    ]) {
      expect(desktopRefusal({ path }), path).toBeNull();
    }
  });

  it("refuses an organization's workspace and anything filed under one", () => {
    expect(desktopRefusal({ path: "/projects", query: { workspace: "personal" } })).toBeNull();
    expect(desktopRefusal({ path: "/projects", query: {} })).toBeNull();
    expect(desktopRefusal({ path: "/projects", query: { workspace: "0b1e4b8e-5d0f-4d0c-9d77-0e3f6f0a1b2c" } })).toBe("organizations");
    expect(desktopRefusal({ path: "/projects", body: { name: "Lease", org_id: null } })).toBeNull();
    expect(desktopRefusal({ path: "/projects", body: { name: "Lease", org_id: "o1" } })).toBe("organizations");
    expect(desktopRefusal({ path: "/chat", body: { orgId: "o1" } })).toBe("organizations");
  });

  it("refuses making something visible to others", () => {
    expect(desktopRefusal({ path: "/skills", body: { name: "Review", visibility: "private" } })).toBeNull();
    expect(desktopRefusal({ path: "/skills", body: { name: "Review", visibility: "organization" } })).toBe("sharing");
    expect(desktopRefusal({ path: "/projects/p1", body: { shared_with: [] } })).toBe("sharing");
    expect(desktopRefusal({ path: "/projects/p1", body: ["org_id"] })).toBeNull();
  });
});

describe("refuseSharingAndOrganizations", () => {
  const app = express();
  app.use(express.json());
  app.use(refuseSharingAndOrganizations);
  app.all(/.*/, (_req, res) => void res.json({ reached: true }));

  it("answers a refused request as a route that is not there", async () => {
    const refused = await request(app).get("/orgs/123/members");
    expect(refused.status).toBe(404);
    expect(refused.body).toEqual({ code: "not_found", detail: "Not found" });
    expect((await request(app).post("/projects/p1/access").send({ email: "a@b.c" })).status).toBe(404);
    expect((await request(app).post("/projects").send({ name: "x", org_id: "o1" })).status).toBe(404);
  });

  it("passes everything else on", async () => {
    expect((await request(app).get("/projects")).body).toEqual({ reached: true });
    expect((await request(app).post("/projects").send({ name: "x" })).body).toEqual({ reached: true });
  });
});
