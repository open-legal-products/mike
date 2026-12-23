// HTTP surface for the skills module. Handlers parse params/query/body,
// call the service layer in skills.service.ts, and map its typed results
// onto status codes and JSON responses.

import { Router, type Request, type Response } from "express";
import type { ParamsFlatDictionary } from "express-serve-static-core";
import { requireAuth } from "../../middleware/auth";
import { asyncRoute, routerErrorHandler } from "../../middleware/asyncRoute";
import { createServerSupabase } from "../../lib/supabase";
import { parsePaginationQuery } from "../../lib/pagination";
import { normalizeSearchTerm } from "../../lib/search";
import {
  resolveWorkspaceFilter,
  sendWorkspaceFailure,
} from "../../lib/workspace";
import { parseSkillSort } from "../../lib/sort";
import { parseSkillScope } from "./skills.overview";
import { sendInternalError } from "../../lib/httpError";
import {
  DOCUMENT_WORKSPACE_MISMATCH_CODE,
  DOCUMENT_WORKSPACE_MISMATCH_DETAIL,
} from "../../lib/documentWorkspace";
import {
  listSkills,
  listSkillsPage,
  listSystemSkills,
  getSkillFilterOptions,
  listSkillIds,
  ensureDefaultsInstalled,
  createSkill,
  updateSkill,
  deleteSkill,
  getSkillDetail,
  findSystemSkill,
  withSystemSkillAccess,
  submitOpenSourceSkill,
  SKILL_CONTRIBUTIONS_ENABLED,
  parseAssetDocumentIds,
  listSkillAssets,
  copyDocumentsToSkillAssets,
  deleteSkillAsset,
  listSkillPeople,
  listSkillShares,
  deleteSkillShare,
  shareSkill,
  type Db,
  type SkillAssetFailure,
  type SkillMetadata,
} from "./skills.service";

export const skillsRouter = Router();


// Installs missing default skills before any listing; a failure here is
// terminal for the request (500 with the opaque internal-error body).
async function ensureDefaultsForRequest(
  db: Db,
  userId: string,
  res: Response,
): Promise<boolean> {
  const result = await ensureDefaultsInstalled(db, userId);
  if (result.ok) return true;
  sendInternalError(res, result.error);
  return false;
}

// Maps a skill-asset service failure onto the status code + detail the
// monolith used for that condition.
function sendSkillAssetFailure(res: Response, failure: SkillAssetFailure) {
  switch (failure.kind) {
    case "skill_not_found":
      return void res.status(404).json({ detail: "Skill not found" });
    case "not_editable":
      return void res
        .status(404)
        .json({ detail: "Skill not found or not editable" });
    case "tabular_unsupported":
      return void res.status(400).json({
        detail: "Assets are only available for assistant skills",
      });
    case "asset_not_found":
      return void res.status(404).json({ detail: "Asset not found" });
    case "documents_not_found":
      return void res
        .status(404)
        .json({ detail: "One or more files could not be found" });
    case "documents_workspace_mismatch":
      return void res.status(400).json({
        code: DOCUMENT_WORKSPACE_MISMATCH_CODE,
        detail: DOCUMENT_WORKSPACE_MISMATCH_DETAIL,
      });
    case "documents_not_ready":
      return void res
        .status(409)
        .json({ detail: "One or more files are not ready" });
    case "db_error":
      return void sendInternalError(res, failure.error);
  }
}

const SKILL_PAGINATION_QUERY_KEYS = [
  "limit",
  "offset",
  "search",
  "sort_key",
  "key",
  "sort_direction",
  "direction",
  "scope",
  "practice",
  "language",
  "jurisdiction",
];

// GET /skills
skillsRouter.get("/", requireAuth, asyncRoute(async (req, res) => {
  const userId = res.locals.userId as string;
  const userEmail = res.locals.userEmail as string | undefined;
  const { type } = req.query as { type?: string };
  const db = createServerSupabase();
  const skillType = typeof type === "string" && type ? type : null;

  if (!(await ensureDefaultsForRequest(db, userId, res))) return;

  const hasPaginationParams = SKILL_PAGINATION_QUERY_KEYS.some(
    (key) => req.query[key] !== undefined,
  );
  const workspace = await resolveWorkspaceFilter(
    db,
    userId,
    req.query.workspace,
  );
  if (!workspace.ok) return void sendWorkspaceFailure(res, workspace);
  const result = hasPaginationParams
    ? await listSkillsPage(db, {
        userId,
        userEmail,
        type: skillType,
        scope: parseSkillScope(req.query.scope),
        pagination: parsePaginationQuery(req.query as Record<string, unknown>),
        searchTerm: normalizeSearchTerm(req.query.search),
        sort: parseSkillSort(req.query as Record<string, unknown>),
        practice: normalizeSearchTerm(req.query.practice),
        language: normalizeSearchTerm(req.query.language),
        jurisdiction: normalizeSearchTerm(req.query.jurisdiction),
        workspace: workspace.workspace,
      })
    : await listSkills(db, { userId, userEmail, type: skillType, workspace: workspace.workspace });
  if (!result.ok) {
    return void sendInternalError(res, result.error);
  }

  res.json(result.data);
}));

// GET /skills/system
// Retained as a compatibility endpoint for older clients. The restructured
// Skills page no longer exposes a System tab; non-default catalog entries
// are presented through /skill-addons instead.
skillsRouter.get("/system", requireAuth, asyncRoute(async (req, res) => {
  const skillType =
    req.query.type === "assistant" || req.query.type === "tabular"
      ? req.query.type
      : null;
  const db = createServerSupabase();
  res.json(await listSystemSkills(db, skillType));
}));

// GET /skills/filter-options (must come before /:skillId routes)
skillsRouter.get("/filter-options", requireAuth, asyncRoute(async (req, res) => {
  const userId = res.locals.userId as string;
  const userEmail = res.locals.userEmail as string | undefined;
  const type =
    req.query.type === "assistant" || req.query.type === "tabular"
      ? req.query.type
      : null;
  const scope = parseSkillScope(req.query.scope);
  const db = createServerSupabase();
  if (!(await ensureDefaultsForRequest(db, userId, res))) return;

  const workspace = await resolveWorkspaceFilter(
    db,
    userId,
    req.query.workspace,
  );
  if (!workspace.ok) return void sendWorkspaceFailure(res, workspace);

  const result = await getSkillFilterOptions(db, {
    userId,
    userEmail,
    type,
    scope,
    workspace: workspace.workspace,
  });
  if (!result.ok) return void sendInternalError(res, result.error);
  res.json(result.options);
}));

// GET /skills/ids (must come before /:skillId routes)
skillsRouter.get("/ids", requireAuth, asyncRoute(async (req, res) => {
  const userId = res.locals.userId as string;
  const userEmail = res.locals.userEmail as string | undefined;
  const db = createServerSupabase();
  if (!(await ensureDefaultsForRequest(db, userId, res))) return;

  const skillType =
    typeof req.query.type === "string" && req.query.type
      ? req.query.type
      : null;
  const workspace = await resolveWorkspaceFilter(
    db,
    userId,
    req.query.workspace,
  );
  if (!workspace.ok) return void sendWorkspaceFailure(res, workspace);

  const result = await listSkillIds(db, {
    userId,
    userEmail,
    type: skillType,
    scope: parseSkillScope(req.query.scope),
    searchTerm: normalizeSearchTerm(req.query.search),
    practice: normalizeSearchTerm(req.query.practice),
    language: normalizeSearchTerm(req.query.language),
    jurisdiction: normalizeSearchTerm(req.query.jurisdiction),
    workspace: workspace.workspace,
  });
  if (!result.ok) return void sendInternalError(res, result.error);
  res.json(result.ids);
}));

// POST /skills
skillsRouter.post("/", requireAuth, asyncRoute(async (req, res) => {
  const userId = res.locals.userId as string;
  const {
    metadata,
    skill_md,
    columns_config,
    org_id,
    visibility,
  } = req.body as {
    metadata?: Partial<SkillMetadata>;
    skill_md?: string;
    columns_config?: unknown;
    org_id?: unknown;
    visibility?: unknown;
  };
  const title = metadata?.title;
  const type = metadata?.type;
  if (!title?.trim())
    return void res.status(400).json({ detail: "metadata.title is required" });
  if (type !== "assistant" && type !== "tabular")
    return void res
      .status(400)
      .json({ detail: "metadata.type must be 'assistant' or 'tabular'" });

  const db = createServerSupabase();
  const result = await createSkill(db, {
    userId,
    title,
    type,
    skill_md,
    columns_config,
    metadata,
    org_id,
    visibility,
  });
  if (!result.ok) {
    if (result.kind === "validation")
      return void res.status(400).json({ detail: result.detail });
    return void sendInternalError(res, result.error);
  }
  res.status(201).json(result.skill);
}));

async function handleSkillUpdate(
  req: Request<ParamsFlatDictionary>,
  res: Response,
) {
  const userId = res.locals.userId as string;
  const userEmail = res.locals.userEmail as string | undefined;
  const { skillId } = req.params;
  const db = createServerSupabase();

  const result = await updateSkill(db, {
    skillId,
    userId,
    userEmail,
    body: req.body,
  });
  if (!result.ok) {
    if (result.kind === "validation")
      return void res.status(400).json({ detail: result.detail });
    if (result.kind === "forbidden")
      return void res.status(403).json({ detail: result.detail });
    return void res
      .status(404)
      .json({ detail: "Skill not found or not editable" });
  }
  res.json(result.body);
}

// PATCH /skills/:skillId
skillsRouter.patch("/:skillId", requireAuth, asyncRoute(handleSkillUpdate));

// DELETE /skills/:skillId
skillsRouter.delete("/:skillId", requireAuth, asyncRoute(async (req, res) => {
  const userId = res.locals.userId as string;
  const userEmail = res.locals.userEmail as string | undefined;
  const { skillId } = req.params;
  const db = createServerSupabase();
  const systemSkill = await findSystemSkill(db, skillId);
  if (systemSkill) {
    return void res.json(withSystemSkillAccess(systemSkill));
  }

  const result = await deleteSkill(db, { userId, userEmail, skillId });
  if (!result.ok) {
    if (result.kind === "not_found")
      return void res.status(404).json({ detail: "Skill not found" });
    return void sendInternalError(res, result.error);
  }
  res.status(204).send();
}));

// POST /skills/:skillId/open-source
skillsRouter.post("/:skillId/open-source", requireAuth, asyncRoute(async (req, res) => {
  if (!SKILL_CONTRIBUTIONS_ENABLED) {
    return void res.status(404).json({ detail: "Skill contributions are disabled" });
  }

  const userId = res.locals.userId as string;
  const userEmail = res.locals.userEmail as string | undefined;
  const { skillId } = req.params;
  const openSourceBody = req.body as {
    contributor_mode?: unknown;
    contributor?: unknown;
  };
  const db = createServerSupabase();

  const result = await submitOpenSourceSkill(db, {
    skillId,
    userId,
    userEmail,
    body: openSourceBody,
  });
  if (!result.ok) {
    if (result.kind === "not_found") {
      return void res
        .status(404)
        .json({ detail: "Skill not found or not open-sourceable" });
    }
    if (result.kind === "validation") {
      return void res.status(400).json({ detail: result.detail });
    }
    return void sendInternalError(res, result.error);
  }

  res.status(result.status).json(result.body);
}));

// GET /skills/:skillId/assets
skillsRouter.get("/:skillId/assets", requireAuth, asyncRoute(async (req, res) => {
  const userId = res.locals.userId as string;
  const userEmail = res.locals.userEmail as string | undefined;
  const db = createServerSupabase();
  const result = await listSkillAssets(db, {
    skillId: req.params.skillId,
    userId,
    userEmail,
  });
  if (!result.ok) return sendSkillAssetFailure(res, result);
  res.json(result.assets);
}));

// POST /skills/:skillId/assets/from-documents
skillsRouter.post(
  "/:skillId/assets/from-documents",
  requireAuth,
  asyncRoute(async (req, res) => {
    // Body validation runs before any client is created, so a malformed
    // selection never opens a database connection.
    const documentIds = parseAssetDocumentIds(req.body?.document_ids);
    if (!documentIds) {
      return void res.status(400).json({
        detail: "document_ids must contain between 1 and 50 unique file IDs",
      });
    }

    const userId = res.locals.userId as string;
    const userEmail = res.locals.userEmail as string | undefined;
    const db = createServerSupabase();
    const result = await copyDocumentsToSkillAssets(db, {
      skillId: req.params.skillId,
      userId,
      userEmail,
      documentIds,
    });
    if (!result.ok) return sendSkillAssetFailure(res, result);
    res.status(201).json(result.assets);
  }),
);

// DELETE /skills/:skillId/assets/:assetId
skillsRouter.delete(
  "/:skillId/assets/:assetId",
  requireAuth,
  asyncRoute(async (req, res) => {
    const userId = res.locals.userId as string;
    const userEmail = res.locals.userEmail as string | undefined;
    const db = createServerSupabase();
    const result = await deleteSkillAsset(db, {
      skillId: req.params.skillId,
      assetId: req.params.assetId,
      userId,
      userEmail,
    });
    if (!result.ok) return sendSkillAssetFailure(res, result);
    res.status(204).send();
  }),
);

// GET /skills/:skillId
skillsRouter.get("/:skillId", requireAuth, asyncRoute(async (req, res) => {
  const userId = res.locals.userId as string;
  const userEmail = res.locals.userEmail as string | undefined;
  const { skillId } = req.params;
  const db = createServerSupabase();
  const systemSkill = await findSystemSkill(db, skillId);
  if (systemSkill) {
    return void res.json(withSystemSkillAccess(systemSkill));
  }

  const result = await getSkillDetail(db, { skillId, userId, userEmail });
  if (!result.ok)
    return void res.status(404).json({ detail: "Skill not found" });
  res.json(result.body);
}));

// GET /skills/:skillId/people
skillsRouter.get("/:skillId/people", requireAuth, asyncRoute(async (req, res) => {
  const userId = res.locals.userId as string;
  const userEmail = res.locals.userEmail as string | undefined;
  const { skillId } = req.params;
  const db = createServerSupabase();

  const result = await listSkillPeople(db, { skillId, userId, userEmail });
  if (!result.ok) {
    if (result.kind === "not_found")
      return void res.status(404).json({ detail: "Skill not found" });
    return void sendInternalError(res, result.error);
  }

  res.json(result.body);
}));

// GET /skills/:skillId/shares
skillsRouter.get("/:skillId/shares", requireAuth, asyncRoute(async (req, res) => {
  const userId = res.locals.userId as string;
  const userEmail = res.locals.userEmail as string | undefined;
  const { skillId } = req.params;
  const db = createServerSupabase();

  const result = await listSkillShares(db, { skillId, userId, userEmail });
  if (!result.ok) {
    if (result.kind === "not_found")
      return void res.status(404).json({ detail: "Skill not found or not editable" });
    return void sendInternalError(res, result.error);
  }

  res.json(result.shares);
}));

// DELETE /skills/:skillId/shares/:shareId
skillsRouter.delete("/:skillId/shares/:shareId", requireAuth, asyncRoute(async (req, res) => {
  const userId = res.locals.userId as string;
  const userEmail = res.locals.userEmail as string | undefined;
  const { skillId, shareId } = req.params;
  const db = createServerSupabase();

  const result = await deleteSkillShare(db, {
    skillId,
    shareId,
    userId,
    userEmail,
  });
  if (!result.ok) {
    if (result.kind === "db_error")
      return void sendInternalError(res, result.error);
    if (result.kind === "validation")
      return void res.status(400).json({ detail: result.detail });
    if (result.kind === "share_not_found")
      return void res.status(404).json({ detail: result.detail });
    return void res.status(404).json({ detail: "Skill not found" });
  }
  res.status(204).send();
}));

// POST /skills/:skillId/share
skillsRouter.post("/:skillId/share", requireAuth, asyncRoute(async (req, res) => {
  const userId = res.locals.userId as string;
  const userEmail = res.locals.userEmail as string | undefined;
  const { skillId } = req.params;
  const { emails, role } = req.body as { emails: string[]; role: unknown };

  if (!emails?.length) return void res.status(400).json({ detail: "emails is required" });

  const db = createServerSupabase();
  const result = await shareSkill(db, {
    skillId,
    userId,
    userEmail,
    emails,
    role,
  });
  if (!result.ok) {
    if (result.kind === "not_found")
      return void res.status(404).json({ detail: "Skill not found or not editable" });
    if (result.kind === "db_error")
      return void sendInternalError(res, result.error);
    return void res.status(400).json({ detail: result.detail });
  }

  res.status(204).send();
}));

skillsRouter.use(routerErrorHandler("[skills]"));
