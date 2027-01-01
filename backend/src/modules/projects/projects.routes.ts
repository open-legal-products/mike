// HTTP layer for the projects module. Handlers parse params/query/body, call
// the service functions in projects.service.ts, and map their typed results
// onto status codes and JSON bodies. Endpoint registration order is
// deliberate — routes shadow each other, so keep new routes below the
// specific paths they must not capture.

import { Router, type Response } from "express";
import { requireAuth, requireMfaIfEnrolled } from "../../middleware/auth";
import { asyncRoute, routerErrorHandler } from "../../middleware/asyncRoute";
import { requestDb } from "../../lib/userDb";
import { sendInternalError } from "../../lib/httpError";
import {
  DOCUMENT_WORKSPACE_MISMATCH_CODE,
  DOCUMENT_WORKSPACE_MISMATCH_DETAIL,
} from "../../lib/documentWorkspace";
import { parsePaginationQuery } from "../../lib/pagination";
import { normalizeSearchTerm } from "../../lib/search";
import {
  resolveWorkspaceFilter,
  sendWorkspaceFailure,
} from "../../lib/workspace";
import { parseProjectSort } from "../../lib/sort";
import { parseProjectScope } from "./projects.overview";
import {
  getProjectsOverview,
  getProjectSummaries,
  searchProjectDirectory,
  getProjectFilterOptions,
  listProjectIds,
  createProject,
  getProjectDetail,
  getProjectPeople,
  listProjectAccess,
  grantProjectAccess,
  revokeProjectAccess,
  updateProject,
  deleteProject,
  exportProjectManifest,
  listProjectDocuments,
  getProjectDirectoryLevel,
  assignOrCopyDocument,
  renameProjectDocument,
  listProjectChats,
  createProjectFolder,
  updateProjectFolder,
  deleteProjectFolder,
  moveProjectDocument,
  resolveProjectFolderPath,
  normalizeOptionalString,
  type ProjectAccessFailure,
} from "./projects.service";
import {
  chosenFolder,
  localFilesEnabled,
  oneFolderAtATime,
  summarizeFolder,
} from "../local-files/localFiles.service";

export const projectsRouter = Router();

// GET /projects
// Pass ?include=documents to also receive each project's documents in the
// same response. The directory pickers (useDirectoryData) previously fanned
// out one GET /projects/:id per project to obtain those documents; with N
// projects that burst — auth check plus several DB queries per request —
// could overwhelm the Supabase gateway. Child and metadata queries remain
// bounded internally, including for legacy callers requesting the full list.
//
// Pagination is opt-in via query params (limit/offset/search/sort_key or
// key/scope). ProjectsOverview.tsx sends them. Legacy tabular-review project
// pickers call this with no query params and must keep getting the full,
// unpaginated list, so the branch below must never default
// to paginating a request that didn't ask for it. `include=documents` selects
// response fields, not pagination; older clients do not fetch another page.
const PROJECT_PAGINATION_QUERY_KEYS = [
  "limit",
  "offset",
  "search",
  "sort_key",
  "key",
  "sort_direction",
  "direction",
  "scope",
  "practice",
  "owner_user_id",
  "workspace",
];

projectsRouter.get("/", requireAuth, asyncRoute(async (req, res) => {
  const userId = res.locals.userId as string;
  const userEmail = res.locals.userEmail as string | undefined;
  const includeDocuments = req.query.include === "documents";
  const db = requestDb(res);

  // GET /projects?view=directory-search — flat filename/project matches for
  // the document picker. Search results do not pretend that a partially
  // loaded project tree is a complete result set.
  if (req.query.view === "directory-search") {
    const searchTerm = normalizeSearchTerm(req.query.search);
    if (!searchTerm) return void res.json([]);
    const workspace = await resolveWorkspaceFilter(
      db,
      userId,
      req.query.workspace,
    );
    if (!workspace.ok) return void sendWorkspaceFailure(res, workspace);
    const result = await searchProjectDirectory(db, {
      userId,
      userEmail,
      searchTerm,
      pagination: parsePaginationQuery(req.query as Record<string, unknown>),
      workspace: workspace.workspace,
    });
    if (!result.ok) return void sendInternalError(res, result.error);
    return void res.json(result.data);
  }

  if (req.query.view === "summary") {
    const workspace = await resolveWorkspaceFilter(
      db,
      userId,
      req.query.workspace,
    );
    if (!workspace.ok) return void sendWorkspaceFailure(res, workspace);
    const result = await getProjectSummaries(db, {
      userId,
      userEmail,
      pagination: parsePaginationQuery(req.query as Record<string, unknown>),
      workspace: workspace.workspace,
    });
    if (!result.ok) return void sendInternalError(res, result.error);
    return void res.json(result.data);
  }

  const participatingOnly = req.query.participating === "true";
  // The IDE picker has no pagination UI. Workspace alone must not truncate
  // its list before the participation filter is applied.
  const hasPaginationParams = PROJECT_PAGINATION_QUERY_KEYS.some(
    (key) => req.query[key] !== undefined && !(participatingOnly && key === "workspace"),
  );
  const workspace = await resolveWorkspaceFilter(
    db,
    userId,
    req.query.workspace,
  );
  if (!workspace.ok) return void sendWorkspaceFailure(res, workspace);

  const result = await getProjectsOverview(db, {
    userId,
    userEmail,
    includeDocuments,
    // The IDE picker lists participation; organization administration and
    // audited private access do not make someone a project participant.
    participatingOnly,
    workspace: workspace.workspace,
    filters: hasPaginationParams
      ? {
          scope: parseProjectScope(req.query.scope),
          pagination: parsePaginationQuery(
            req.query as Record<string, unknown>,
          ),
          searchTerm: normalizeSearchTerm(req.query.search),
          sort: parseProjectSort(req.query as Record<string, unknown>),
          practice: normalizeSearchTerm(req.query.practice),
          ownerUserId: normalizeSearchTerm(req.query.owner_user_id),
          workspace: workspace.workspace,
        }
      : undefined,
  });
  if (!result.ok) return void sendInternalError(res, result.error);
  res.json(result.data);
}));

// POST /projects
projectsRouter.post("/", requireAuth, asyncRoute(async (req, res) => {
  const userId = res.locals.userId as string;
  if (
    req.body &&
    typeof req.body === "object" &&
    "shared_with" in req.body
  )
    return void res.status(400).json({
      detail:
        "shared_with is no longer supported; use the project access endpoints.",
    });
  const { name, cm_number, practice, org_id, visibility, memory_enabled } =
    req.body as {
      name: string;
      cm_number?: string;
      practice?: string;
      org_id?: string | null;
      visibility?: unknown;
      memory_enabled?: boolean;
    };
  const db = requestDb(res);

  const create = (localFolder?: string) =>
    createProject(db, {
      userId,
      userEmail: res.locals.userEmail as string | undefined,
      name,
      cm_number,
      practice,
      org_id,
      visibility,
      memory_enabled,
      localFolder,
    });

  // Desktop: a project made from a folder the person already has. The folder
  // is checked here, with the reason given when it cannot be one.
  const requestedFolder = (req.body as { folder?: unknown }).folder;
  const fromFolder = requestedFolder !== undefined && requestedFolder !== null;
  if (fromFolder && (!localFilesEnabled() || typeof requestedFolder !== "string"))
    return void res.status(400).json({ detail: "folder is not supported" });
  const outcome = fromFolder
    ? // Checked and given in one turn. Of two requests for one folder, the
      // second is checked against the project the first has made by then.
      await oneFolderAtATime(userId, async () => {
        // Only a folder the person chose in the system's folder picker, or
        // dropped on the window: the request says which of those it means.
        const chosen = await chosenFolder(requestedFolder as string);
        const summary = chosen
          ? await summarizeFolder(db, { userId, folder: chosen })
          : { ok: false as const, refusal: { reason: "not_found" as const } };
        if (!summary.ok) return { refusal: summary.refusal };
        return { result: await create(summary.folder) };
      })
    : { result: await create() };
  if ("refusal" in outcome)
    return void res.status(400).json({
      code: "folder_refused",
      detail: "This folder cannot be used for a project.",
      refusal: outcome.refusal,
    });
  const { result } = outcome;
  if (!result.ok) {
    if (result.kind === "db_error")
      return void sendInternalError(res, result.error);
    return void res.status(400).json({ detail: result.detail });
  }
  res.status(201).json(result.project);
}));

// GET /projects/:projectId/directory
// Returns one folder level so file pickers can expand projects without
// downloading every document and subfolder for every project up front.
projectsRouter.get("/:projectId/directory", requireAuth, asyncRoute(async (req, res) => {
  const userId = res.locals.userId as string;
  const userEmail = res.locals.userEmail as string | undefined;
  const { projectId } = req.params;
  const db = requestDb(res);

  const result = await getProjectDirectoryLevel(db, {
    projectId,
    userId,
    userEmail,
    parentFolderId: normalizeOptionalString(req.query.parent_folder_id),
    pagination: parsePaginationQuery(req.query as Record<string, unknown>),
  });
  if (!result.ok) {
    if (result.kind === "forbidden")
      return void res.status(404).json({ detail: "Project not found" });
    return void sendInternalError(res, result.error);
  }
  res.json(result.body);
}));

// GET /projects/filter-options (must come before /:projectId routes)
projectsRouter.get("/filter-options", requireAuth, asyncRoute(async (req, res) => {
  const userId = res.locals.userId as string;
  const userEmail = res.locals.userEmail as string | undefined;
  const db = requestDb(res);
  const workspace = await resolveWorkspaceFilter(
    db,
    userId,
    req.query.workspace,
  );
  if (!workspace.ok) return void sendWorkspaceFailure(res, workspace);

  const result = await getProjectFilterOptions(db, {
    userId,
    userEmail,
    workspace: workspace.workspace,
  });
  if (!result.ok) return void sendInternalError(res, result.error);
  res.json(result.body);
}));

// GET /projects/ids (must come before /:projectId routes)
// Lightweight id + owner list for every project matching the current
// filters — backs "select all matching" bulk actions so the client doesn't
// have to page through full project payloads just to collect checkboxes.
projectsRouter.get("/ids", requireAuth, asyncRoute(async (req, res) => {
  const userId = res.locals.userId as string;
  const userEmail = res.locals.userEmail as string | undefined;
  const db = requestDb(res);
  const workspace = await resolveWorkspaceFilter(
    db,
    userId,
    req.query.workspace,
  );
  if (!workspace.ok) return void sendWorkspaceFailure(res, workspace);

  const result = await listProjectIds(db, {
    userId,
    userEmail,
    scope: parseProjectScope(req.query.scope),
    searchTerm: normalizeSearchTerm(req.query.search),
    practice: normalizeSearchTerm(req.query.practice),
    ownerUserId: normalizeSearchTerm(req.query.owner_user_id),
    workspace: workspace.workspace,
  });
  if (!result.ok) return void sendInternalError(res, result.error);
  res.json(result.ids);
}));

// GET /projects/:projectId
projectsRouter.get("/:projectId", requireAuth, asyncRoute(async (req, res) => {
  const userId = res.locals.userId as string;
  const userEmail = res.locals.userEmail as string | undefined;
  const { projectId } = req.params;
  const db = requestDb(res);

  const result = await getProjectDetail(db, { projectId, userId, userEmail });
  if (!result.ok) {
    if (result.kind === "db_error")
      return void sendInternalError(res, result.error);
    return void res.status(404).json({ detail: "Project not found" });
  }
  res.json(result.body);
}));

// GET /projects/:projectId/people
// Resolve the creator + every direct grantee to {email, display_name, role}.
// Used by the People modal so the UI can show display names where available,
// tag the current user as "You", and — new here — say what each person can
// actually do.
projectsRouter.get("/:projectId/people", requireAuth, asyncRoute(async (req, res) => {
  const userId = res.locals.userId as string;
  const userEmail = res.locals.userEmail as string | undefined;
  const { projectId } = req.params;
  const db = requestDb(res);

  const result = await getProjectPeople(db, { projectId, userId, userEmail });
  if (!result.ok) {
    if (result.kind === "db_error")
      return void sendInternalError(res, result.error);
    return void res.status(404).json({ detail: "Project not found" });
  }
  res.json(result.body);
}));

// ---------------------------------------------------------------------------
// Direct access grants
// ---------------------------------------------------------------------------
//
// Sharing is an Owner power (`access.manage`). Personal projects use direct
// email grants; organization projects use organization-member overrides.

// Map the access service's refusals onto their status codes. `db_error`
// carries a raw driver message, so it goes out through sendInternalError.
function sendProjectAccessFailure(
  res: Response,
  failure: ProjectAccessFailure,
) {
  if (failure.kind === "db_error")
    return void sendInternalError(res, failure.error);
  const status =
    failure.kind === "not_found" ? 404 : failure.kind === "forbidden" ? 403 : 400;
  res.status(status).json({ detail: failure.detail });
}

// GET /projects/:projectId/access — the grant list, for whoever may manage
// it. This is the management surface: each row carries who granted it and
// when, and its one consumer is the People modal's role pickers, which only
// render for Owners. Serving it at mere reachability let any Viewer — the
// outside-counsel tier — enumerate every recipient, role and grantor on the
// matter.
projectsRouter.get("/:projectId/access", requireAuth, asyncRoute(async (req, res) => {
  const userId = res.locals.userId as string;
  const userEmail = res.locals.userEmail as string | undefined;
  const { projectId } = req.params;
  const db = requestDb(res);

  const result = await listProjectAccess(db, { projectId, userId, userEmail });
  if (!result.ok) return void sendProjectAccessFailure(res, result);
  res.json(result.body);
}));

// POST /projects/:projectId/access — grant or re-role one recipient.
projectsRouter.post("/:projectId/access", requireAuth, asyncRoute(async (req, res) => {
  const userId = res.locals.userId as string;
  const userEmail = res.locals.userEmail as string | undefined;
  const { projectId } = req.params;
  const db = requestDb(res);

  const result = await grantProjectAccess(db, {
    projectId,
    userId,
    userEmail,
    body: (req.body ?? {}) as { email?: unknown; role?: unknown },
  });
  if (!result.ok) return void sendProjectAccessFailure(res, result);
  res.status(201).json(result.grant);
}));

// DELETE /projects/:projectId/access/:email — revoke one recipient.
projectsRouter.delete(
  "/:projectId/access/:email",
  requireAuth,
  asyncRoute(async (req, res) => {
    const userId = res.locals.userId as string;
    const userEmail = res.locals.userEmail as string | undefined;
    const { projectId } = req.params;
    const db = requestDb(res);

    const result = await revokeProjectAccess(db, {
      projectId,
      userId,
      userEmail,
      targetEmail: decodeURIComponent(req.params.email),
    });
    if (!result.ok) return void sendProjectAccessFailure(res, result);
    res.status(204).send();
  }),
);

// PATCH /projects/:projectId
projectsRouter.patch("/:projectId", requireAuth, asyncRoute(async (req, res) => {
  const userId = res.locals.userId as string;
  const userEmail = res.locals.userEmail as string | undefined;
  const { projectId } = req.params;
  if (
    req.body &&
    typeof req.body === "object" &&
    "shared_with" in req.body
  )
    return void res.status(400).json({
      detail:
        "shared_with is no longer supported; use the project access endpoints.",
    });
  const db = requestDb(res);

  const result = await updateProject(db, {
    projectId,
    userId,
    userEmail,
    body: req.body ?? {},
  });
  if (!result.ok) {
    if (result.kind === "forbidden")
      return void res.status(403).json({ detail: result.detail });
    if (result.kind === "validation")
      return void res.status(400).json({ detail: result.detail });
    if (result.kind === "db_error")
      return void sendInternalError(res, result.error);
    return void res.status(404).json({ detail: "Project not found" });
  }
  res.json(result.body);
}));

// DELETE /projects/:projectId
projectsRouter.delete("/:projectId", requireAuth, asyncRoute(async (req, res) => {
  const userId = res.locals.userId as string;
  const userEmail = res.locals.userEmail as string | undefined;
  const { projectId } = req.params;
  const db = requestDb(res);

  const result = await deleteProject(db, { projectId, userId, userEmail });
  if (!result.ok) {
    if (result.kind === "not_found")
      return void res.status(404).json({ detail: "Project not found" });
    if (result.kind === "forbidden")
      return void res.status(403).json({ detail: result.detail });
    return void sendInternalError(res, result.error);
  }
  res.status(204).send();
}));

// GET /projects/:projectId/documents
projectsRouter.get("/:projectId/documents", requireAuth, asyncRoute(async (req, res) => {
  const userId = res.locals.userId as string;
  const userEmail = res.locals.userEmail as string | undefined;
  const { projectId } = req.params;
  const db = requestDb(res);

  const result = await listProjectDocuments(db, {
    projectId,
    userId,
    userEmail,
  });
  if (!result.ok)
    return void res.status(404).json({ detail: "Project not found" });
  res.json(result.docs);
}));

// GET /projects/:projectId/export — tamper-evident manifest of the project's
// documents: every version with its content_sha256 plus the accept/reject
// trail, under a SHA-256 digest that is Ed25519-signed when the deployment has
// MANIFEST_SIGNING_KEY set. To check an export, recompute a downloaded file's
// SHA-256 and compare, then check the manifest's signature against the key
// served at GET /manifest-signing-key. See the README.
projectsRouter.get(
  "/:projectId/export",
  requireAuth,
  requireMfaIfEnrolled,
  asyncRoute(async (req, res) => {
    const userId = res.locals.userId as string;
    const userEmail = res.locals.userEmail as string | undefined;
    const { projectId } = req.params;
    const db = requestDb(res);

    const result = await exportProjectManifest(db, {
      projectId,
      userId,
      userEmail,
    });
    if (!result.ok) {
      if (result.kind === "forbidden")
        return void res.status(404).json({ detail: "Project not found" });
      return void res
        .status(500)
        .json({ detail: "Failed to build project export manifest" });
    }
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${result.filename}"`,
    );
    res.json(result.data);
  }),
);

// POST /projects/:projectId/documents/:documentId — assign or copy existing doc into project
projectsRouter.post(
  "/:projectId/documents/:documentId",
  requireAuth,
  asyncRoute(async (req, res) => {
    const userId = res.locals.userId as string;
    const userEmail = res.locals.userEmail as string | undefined;
    const { projectId, documentId } = req.params;
    const db = requestDb(res);

    const result = await assignOrCopyDocument(db, {
      projectId,
      documentId,
      userId,
      userEmail,
    });
    if (!result.ok) {
      switch (result.kind) {
        case "forbidden":
          return void res.status(404).json({ detail: "Project not found" });
        // Seeing the project but not being allowed to organize it is a
        // refusal, not a missing matter.
        case "role_forbidden":
          return void res.status(403).json({ detail: result.detail });
        case "doc_not_found":
          return void res.status(404).json({ detail: "Document not found" });
        case "workspace_mismatch":
          return void res.status(400).json({
            code: DOCUMENT_WORKSPACE_MISMATCH_CODE,
            detail: DOCUMENT_WORKSPACE_MISMATCH_DETAIL,
          });
        case "no_active_version":
          return void res
            .status(404)
            .json({ detail: "Source document has no active version" });
        case "update_failed":
          return void res
            .status(500)
            .json({ detail: "Failed to update document" });
        case "read_failed":
          if (result.error) return void sendInternalError(res, result.error);
          return void res
            .status(500)
            .json({ detail: "Failed to read source document bytes" });
        case "copy_failed":
          return void res
            .status(500)
            .json({ detail: "Failed to copy document" });
        case "db_error":
          return void sendInternalError(res, result.error);
      }
    }
    res.status(result.status).json(result.doc);
  }),
);

// PATCH /projects/:projectId/documents/:documentId — rename a project document
projectsRouter.patch("/:projectId/documents/:documentId", requireAuth, asyncRoute(async (req, res) => {
  const userId = res.locals.userId as string;
  const userEmail = res.locals.userEmail as string | undefined;
  const { projectId, documentId } = req.params;
  const db = requestDb(res);

  const result = await renameProjectDocument(db, {
    projectId,
    documentId,
    userId,
    userEmail,
    filename: req.body?.filename,
  });
  if (!result.ok) {
    if (result.kind === "role_forbidden")
      return void res.status(403).json({ detail: result.detail });
    if (result.kind === "forbidden")
      return void res.status(404).json({ detail: "Project not found" });
    if (result.kind === "doc_not_found")
      return void res.status(404).json({ detail: "Document not found" });
    if (result.kind === "db_error")
      return void sendInternalError(res, result.error);
    return void res.status(400).json({ detail: result.detail });
  }
  res.json(result.doc);
}));

// GET /projects/:projectId/chats — every assistant chat under this project
// (any author with project access). Used by the project page's chat tab so
// it doesn't have to filter the global GET /chat list. Since 20260902_05 the
// global list shows these too (its predicate matches ensureChatAccess), so
// this endpoint is a convenience scoping, not the only way to find them.
projectsRouter.get("/:projectId/chats", requireAuth, asyncRoute(async (req, res) => {
  const userId = res.locals.userId as string;
  const userEmail = res.locals.userEmail as string | undefined;
  const { projectId } = req.params;
  const db = requestDb(res);

  const result = await listProjectChats(db, { projectId, userId, userEmail });
  if (!result.ok) {
    if (result.kind === "forbidden")
      return void res.status(404).json({ detail: "Project not found" });
    return void sendInternalError(res, result.error);
  }
  res.json(result.chats);
}));

// ── Folder routes ─────────────────────────────────────────────────────────────

// POST /projects/:projectId/folder-paths/resolve
projectsRouter.post(
  "/:projectId/folder-paths/resolve",
  requireAuth,
  asyncRoute(async (req, res) => {
    const userId = res.locals.userId as string;
    const userEmail = res.locals.userEmail as string | undefined;
    const { projectId } = req.params;
    const body = req.body as {
      base_folder_id?: string | null;
      segments?: unknown;
      conflict_resolution?: unknown;
    };

    const db = requestDb(res);
    const result = await resolveProjectFolderPath(db, {
      projectId,
      userId,
      userEmail,
      body,
    });
    if (!result.ok) {
      if (result.kind === "invalid_path")
        return void res.status(400).json({ detail: "Invalid folder path" });
      if (result.kind === "role_forbidden")
        return void res.status(403).json({ detail: result.detail });
      if (result.kind === "forbidden")
        return void res.status(404).json({ detail: "Project not found" });
      if (result.kind === "parent_not_found")
        return void res.status(404).json({ detail: "Parent folder not found" });
      return void res.status(500).json({
        detail: "Could not prepare this folder upload. Please try again.",
      });
    }
    res.json(result.data);
  }),
);

// POST /projects/:projectId/folders
projectsRouter.post("/:projectId/folders", requireAuth, asyncRoute(async (req, res) => {
  const userId = res.locals.userId as string;
  const userEmail = res.locals.userEmail as string | undefined;
  const { projectId } = req.params;
  const { name, parent_folder_id } = req.body as { name: string; parent_folder_id?: string | null };
  if (typeof name !== "string" || !name.trim()) return void res.status(400).json({ detail: "name is required" });

  const db = requestDb(res);
  const result = await createProjectFolder(db, {
    projectId,
    userId,
    userEmail,
    name,
    parent_folder_id,
  });
  if (!result.ok) {
    if (result.kind === "validation")
      return void res.status(400).json({ detail: result.detail });
    if (result.kind === "role_forbidden")
      return void res.status(403).json({ detail: result.detail });
    if (result.kind === "forbidden")
      return void res.status(404).json({ detail: "Project not found" });
    if (result.kind === "parent_not_found")
      return void res.status(404).json({ detail: "Parent folder not found" });
    return void sendInternalError(res, result.error);
  }
  res.status(201).json(result.folder);
}));

// PATCH /projects/:projectId/folders/:folderId
projectsRouter.patch("/:projectId/folders/:folderId", requireAuth, asyncRoute(async (req, res) => {
  const userId = res.locals.userId as string;
  const userEmail = res.locals.userEmail as string | undefined;
  const { projectId, folderId } = req.params;
  const body = req.body as { name?: string; parent_folder_id?: string | null };
  const db = requestDb(res);

  const result = await updateProjectFolder(db, {
    projectId,
    folderId,
    userId,
    userEmail,
    body,
  });
  if (!result.ok) {
    if (result.kind === "validation")
      return void res.status(400).json({ detail: result.detail });
    if (result.kind === "role_forbidden")
      return void res.status(403).json({ detail: result.detail });
    if (result.kind === "forbidden")
      return void res.status(404).json({ detail: "Project not found" });
    if (result.kind === "parent_not_found")
      return void res.status(404).json({ detail: "Parent folder not found" });
    if (result.kind === "cycle")
      return void res
        .status(400)
        .json({ detail: "Cannot move a folder into itself or a descendant" });
    return void res.status(404).json({ detail: "Folder not found" });
  }
  res.json(result.folder);
}));

// DELETE /projects/:projectId/folders/:folderId
projectsRouter.delete("/:projectId/folders/:folderId", requireAuth, asyncRoute(async (req, res) => {
  const userId = res.locals.userId as string;
  const userEmail = res.locals.userEmail as string | undefined;
  const { projectId, folderId } = req.params;
  const db = requestDb(res);

  const result = await deleteProjectFolder(db, {
    projectId,
    folderId,
    userId,
    userEmail,
  });
  if (!result.ok) {
    if (result.kind === "role_forbidden")
      return void res.status(403).json({ detail: result.detail });
    if (result.kind === "forbidden")
      return void res.status(404).json({ detail: "Project not found" });
    if (result.kind === "not_found")
      return void res.status(404).json({ detail: "Folder not found" });
    return void sendInternalError(res, result.error);
  }
  res.status(204).send();
}));

// PATCH /projects/:projectId/documents/:documentId/folder — move doc to a folder
projectsRouter.patch("/:projectId/documents/:documentId/folder", requireAuth, asyncRoute(async (req, res) => {
  const userId = res.locals.userId as string;
  const userEmail = res.locals.userEmail as string | undefined;
  const { projectId, documentId } = req.params;
  const { folder_id } = req.body as { folder_id: string | null };
  const db = requestDb(res);

  const result = await moveProjectDocument(db, {
    projectId,
    documentId,
    userId,
    userEmail,
    folder_id,
  });
  if (!result.ok) {
    if (result.kind === "role_forbidden")
      return void res.status(403).json({ detail: result.detail });
    if (result.kind === "forbidden")
      return void res.status(404).json({ detail: "Project not found" });
    if (result.kind === "folder_not_found")
      return void res.status(404).json({ detail: "Folder not found" });
    return void res.status(404).json({ detail: "Document not found" });
  }
  res.json(result.doc);
}));

projectsRouter.use(routerErrorHandler("[projects]"));
