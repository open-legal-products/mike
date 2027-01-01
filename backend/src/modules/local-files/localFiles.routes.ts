// HTTP layer for the local-files module. Mounted at /local-files, and only
// by the desktop app's backend.
//
// What the app asks: where the folders are, where one document's file is,
// how far a project's reading has got, whether a folder can be a project.
// What only the desktop shell may ask: to move the Mike folder. That request
// must carry the token the shell started this backend with, so a page cannot
// make it, and it can name only a folder the person chose in the system's
// folder picker (localFiles.chosen.ts).

import { timingSafeEqual } from "node:crypto";
import { Router, type Request } from "express";
import { requireAuth } from "../../middleware/auth";
import { asyncRoute, routerErrorHandler } from "../../middleware/asyncRoute";
import { requestDb } from "../../lib/userDb";
import { sendServiceFailure } from "../../lib/serviceResult";
import {
  chosenFolder,
  getDocumentPath,
  getFolderPath,
  getLocalFolders,
  getProjectFolder,
  localFilesRevisions,
  moveMikeFolder,
  relocateProjectFolder,
  summarizeFolder,
  syncLocalFiles,
} from "./localFiles.service";

export const localFilesRouter = Router();

localFilesRouter.use(requireAuth);

function fromShell(req: Request): boolean {
  const expected = process.env.MIKE_SHELL_TOKEN ?? "";
  const given = String(req.get("x-mike-shell-token") ?? "");
  if (expected.length < 32 || given.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

localFilesRouter.get("/", asyncRoute(async (_req, res) => {
  const folders = getLocalFolders();
  if (!folders) return res.status(404).json({ code: "not_found", detail: "Not found" });
  return res.json(folders);
}));

// Asked every couple of seconds by an open page, so it reads nothing: the
// counts are kept by the runner as it works.
localFilesRouter.get("/revisions", (_req, res) => {
  res.json(localFilesRevisions());
});

localFilesRouter.post("/sync", asyncRoute(async (_req, res) => {
  await syncLocalFiles({ everything: true });
  return res.json({ ok: true });
}));

localFilesRouter.get("/documents/:documentId", asyncRoute(async (req, res) => {
  const result = await getDocumentPath(requestDb(res), {
    userId: String(res.locals.userId ?? ""),
    documentId: String(req.params.documentId ?? ""),
  });
  if (!result.ok) return sendServiceFailure(res, result);
  return res.json(result.data);
}));

localFilesRouter.get("/folders/:scope/:folderId", asyncRoute(async (req, res) => {
  const scope = req.params.scope === "library" ? "library" : req.params.scope === "project" ? "project" : null;
  if (!scope) return res.status(404).json({ code: "not_found", detail: "Not found" });
  const result = await getFolderPath(requestDb(res), {
    userId: String(res.locals.userId ?? ""),
    scope,
    folderId: String(req.params.folderId ?? ""),
  });
  if (!result.ok) return sendServiceFailure(res, result);
  return res.json(result.data);
}));

localFilesRouter.get("/projects/:projectId", asyncRoute(async (req, res) => {
  const result = await getProjectFolder(requestDb(res), {
    userId: String(res.locals.userId ?? ""),
    projectId: String(req.params.projectId ?? ""),
  });
  if (!result.ok) return sendServiceFailure(res, result);
  return res.json(result.data);
}));

// The project's folder was moved; the person says where it is now.
localFilesRouter.post("/projects/:projectId/locate", asyncRoute(async (req, res) => {
  const folder = typeof req.body?.path === "string" ? req.body.path : "";
  if (!folder) return res.status(400).json({ detail: "path is required" });
  const db = requestDb(res);
  const userId = String(res.locals.userId ?? "");
  const projectId = String(req.params.projectId ?? "");
  const summary = await summarizeFolder(db, { userId, folder, exceptProjectId: projectId });
  if (!summary.ok) {
    return res.status(400).json({
      code: "folder_refused",
      detail: "This folder cannot be used for a project.",
      refusal: summary.refusal,
    });
  }
  const moved = await relocateProjectFolder(db, { userId, projectId, folder: summary.folder });
  if (!moved) return res.status(404).json({ detail: "Project not found" });
  return res.json({ ok: true, folder: summary.folder });
}));

localFilesRouter.post("/folder", asyncRoute(async (req, res) => {
  const folder = typeof req.body?.path === "string" ? req.body.path : "";
  if (!folder) return res.status(400).json({ detail: "path is required" });
  const summary = await summarizeFolder(requestDb(res), {
    userId: String(res.locals.userId ?? ""),
    folder,
  });
  return res.json(summary);
}));

localFilesRouter.post("/move", asyncRoute(async (req, res) => {
  if (!fromShell(req)) return res.status(404).json({ code: "not_found", detail: "Not found" });
  const requested = typeof req.body?.parent === "string" ? req.body.parent : "";
  if (!requested) return res.status(400).json({ detail: "parent is required" });
  // Where the person said, in the system's folder picker: the request only
  // says which of their choices it means.
  const parent = await chosenFolder(requested);
  if (!parent) return res.status(409).json({ ok: false, reason: "not_chosen" });
  const result = await moveMikeFolder(parent);
  if (result.ok) return res.json(result);
  return res.status(result.reason === "failed" ? 500 : 409).json(result);
}));

localFilesRouter.use(routerErrorHandler("[local-files]"));
