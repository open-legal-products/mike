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
  oneFolderAtATime,
  relocateProjectFolder,
  summarizeFolder,
  syncLocalFiles,
} from "./localFiles.service";

export const localFilesRouter = Router();

localFilesRouter.use(requireAuth);

// A page can ask about a folder only once the person has chosen it in the
// system's folder picker or dropped it on the window (localFiles.chosen.ts).
// Any other path is answered as a folder that is not there, and is not looked at.
const NOT_CHOSEN = { ok: false as const, refusal: { reason: "not_found" as const } };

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
  const requested = typeof req.body?.path === "string" ? req.body.path : "";
  if (!requested) return res.status(400).json({ detail: "path is required" });
  const db = requestDb(res);
  const userId = String(res.locals.userId ?? "");
  const projectId = String(req.params.projectId ?? "");
  // Checked and given in one turn: no other project of theirs is given a
  // folder between the check and the write.
  const outcome = await oneFolderAtATime(userId, async () => {
    // The folder the person chose; the request only says which choice it means.
    const folder = await chosenFolder(requested);
    const summary = folder
      ? await summarizeFolder(db, { userId, folder, exceptProjectId: projectId })
      : NOT_CHOSEN;
    if (!summary.ok) return { refusal: summary.refusal };
    const moved = await relocateProjectFolder(db, {
      userId,
      projectId,
      folder: summary.folder,
      confirmed: req.body?.confirmed === true,
    });
    if (moved.ok) return { folder: summary.folder };
    // None of the project's documents are in it: not its folder.
    if (moved.reason === "not_this_project") return { refusal: { reason: "not_this_project" as const } };
    // It may be: the person is asked, and says so with the same request.
    if (moved.reason === "only_names") return { unsure: summary.folder };
    return { missing: true as const };
  });
  if ("folder" in outcome) return res.json({ ok: true, folder: outcome.folder });
  if ("unsure" in outcome) return res.json({ ok: false, folder: outcome.unsure, reason: "only_names" });
  if ("missing" in outcome) return res.status(404).json({ detail: "Project not found" });
  return res.status(400).json({
    code: "folder_refused",
    detail:
      outcome.refusal.reason === "not_this_project"
        ? "This folder does not hold this project's documents."
        : "This folder cannot be used for a project.",
    refusal: outcome.refusal,
  });
}));

localFilesRouter.post("/folder", asyncRoute(async (req, res) => {
  const requested = typeof req.body?.path === "string" ? req.body.path : "";
  if (!requested) return res.status(400).json({ detail: "path is required" });
  const folder = await chosenFolder(requested);
  if (!folder) return res.json(NOT_CHOSEN);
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
