// What the desktop app's backend leaves out: sharing and organizations.
//
// The desktop app is one person's work on their own computer. Its web pages
// offer neither, and a direct request for either is answered here as a route
// that does not exist, before any router sees it. The self-hosted backend
// never installs this (see app.ts): there both are unchanged.

import type { NextFunction, Request, Response } from "express";

/** Path segments that name who else can reach something. */
const SHARING_SEGMENTS: ReadonlySet<string> = new Set([
  "people",
  "access",
  "shares",
  "share",
  "leave",
]);

/** The mounts whose items can be shared (app.ts). */
const SHAREABLE_MOUNTS: ReadonlySet<string> = new Set([
  "chat",
  "projects",
  "tabular-review",
  "skills",
  "playbooks",
  "single-documents",
  "library",
]);

/** `/user` routes that exist only for sharing: finding and inviting people. */
const USER_SHARING_ROUTES: ReadonlySet<string> = new Set(["invitations", "lookup"]);

const PERSONAL_WORKSPACE = "personal";
const PRIVATE_VISIBILITY = "private";

export type DesktopRefusal = "organizations" | "sharing";

type RequestShape = {
  path: string;
  query?: Record<string, unknown>;
  body?: unknown;
};

const present = (value: unknown) => value !== undefined && value !== null && value !== "";

/**
 * Why the desktop backend refuses a request, or null when it does not.
 *
 * `path` is the path the routers are mounted on, after any `/api` prefix has
 * been removed.
 */
export function desktopRefusal(request: RequestShape): DesktopRefusal | null {
  const segments = request.path.split("/").filter(Boolean).map((segment) => segment.toLowerCase());
  const [mount, second] = segments;
  if (mount === "orgs") return "organizations";
  if (mount === "user" && second !== undefined && USER_SHARING_ROUTES.has(second)) return "sharing";
  if (mount !== undefined && SHAREABLE_MOUNTS.has(mount) && segments.slice(2).some((segment) => SHARING_SEGMENTS.has(segment))) {
    return "sharing";
  }

  // A list narrowed to an organization's workspace, or something filed under
  // one. Personal is the only workspace there is.
  const workspace = request.query?.workspace;
  if (present(workspace) && workspace !== PERSONAL_WORKSPACE) return "organizations";
  if (request.body !== null && typeof request.body === "object" && !Array.isArray(request.body)) {
    const body = request.body as Record<string, unknown>;
    if (present(body.org_id) || present(body.orgId)) return "organizations";
    if (present(body.visibility) && body.visibility !== PRIVATE_VISIBILITY) return "sharing";
    if ("shared_with" in body) return "sharing";
  }
  return null;
}

/** Answers what `desktopRefusal` refuses as a route that is not there. */
export function refuseSharingAndOrganizations(req: Request, res: Response, next: NextFunction): void {
  if (!desktopRefusal({ path: req.path, query: req.query, body: req.body })) {
    next();
    return;
  }
  res.status(404).json({ code: "not_found", detail: "Not found" });
}
