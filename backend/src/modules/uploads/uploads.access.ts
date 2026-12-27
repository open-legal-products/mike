// Authorization for an upload session's destination.
//
// A manifest names where its files should land — a standalone document, a
// project folder, a library folder, a skill asset, or a specific version
// of an existing document. This guard proves the caller may write there
// both before signing a URL and when a queued skill or version write runs.
//
// Every rejection is a 404 unless the caller demonstrably knows the resource:
// a wrong-scope destination must not double as an existence oracle.

import {
  can,
  checkProjectAccess,
  checkSkillAccess,
  skillContentRole,
  ensureDocAccess,
  resolveStandaloneOrgId,
} from "../../lib/access";
import { canManageDocument } from "../documents/documents.service";
import type { Db } from "../../lib/supabase";
import type { UploadSessionFile, UploadSessionRequest } from "./uploads.manifest";
import {
  failure,
  internalFailure,
  type UploadOutcome,
} from "./uploads.shared";

/**
 * "Not found" is for skills the caller cannot see at all. A Viewer who can
 * open a skill but not change it gets a refusal that names the reason.
 */
const SKILL_EDIT_FORBIDDEN =
  "You do not have permission to add documents to this skill.";

export async function validateSkillAssetAccess(
  skillId: string,
  userId: string,
  userEmail: string | undefined,
  db: Db,
): Promise<UploadOutcome> {
  const access = await checkSkillAccess(skillId, userId, userEmail, db);
  if (!access.ok)
    return failure(404, { detail: "Skill not found or not editable" });
  if (!can(skillContentRole(access), "content.edit"))
    return failure(403, { detail: SKILL_EDIT_FORBIDDEN });
  return { ok: true, skillId, skillOrgId: access.skill.org_id ?? null };
}

export async function validateDestinationAccess(
  manifest: {
    purpose: UploadSessionRequest["purpose"];
    destination: Record<string, unknown>;
    files: Pick<UploadSessionFile, "file_type" | "target_folder_id">[];
  },
  userId: string,
  userEmail: string | undefined,
  db: Db,
): Promise<UploadOutcome> {
  const { destination } = manifest;

  if (manifest.purpose === "document_create" && destination.scope !== "skill") {
    // Uploaded on its own, a document belongs to the workspace the manifest
    // names: an organization the caller belongs to, or Personal.
    let workspaceOrgId: string | null = null;
    if (destination.scope === "standalone" || destination.scope === "library") {
      const workspace = await resolveStandaloneOrgId(db, {
        userId,
        orgId: destination.org_id,
      });
      if (!workspace.ok) return failure(400, { detail: workspace.detail });
      workspaceOrgId = workspace.orgId;
    }
    if (destination.scope === "standalone") return { ok: true };
    if (destination.scope === "project") {
      const projectId = destination.project_id as string;
      const access = await checkProjectAccess(projectId, userId, userEmail, db);
      // Uploading into a project is content work: a viewer can open the
      // project but must not be able to open an upload session into it. That
      // viewer is refused, not told the project vanished.
      if (!access.ok) return failure(404, { detail: "Project not found" });
      if (!can(access.projectRole, "content.edit"))
        return failure(403, {
          detail: "You do not have permission to write in this project.",
        });
      const folderIds = Array.from(
        new Set(
          [
            destination.folder_id as string | null | undefined,
            ...manifest.files.map((file) => file.target_folder_id),
          ].filter((value): value is string => !!value),
        ),
      );
      if (folderIds.length) {
        const { data, error } = await db
          .from("project_subfolders")
          .select("id")
          .eq("project_id", projectId)
          .in("id", folderIds);
        if (error) return internalFailure(error);
        if ((data ?? []).length !== folderIds.length) {
          return failure(404, { detail: "Folder not found" });
        }
      }
      return { ok: true };
    }

    const folderIds = Array.from(
      new Set(
        [
          destination.folder_id as string | null | undefined,
          ...manifest.files.map((file) => file.target_folder_id),
        ].filter((value): value is string => !!value),
      ),
    );
    if (!folderIds.length) return { ok: true };
    // A folder is in one workspace: a document filed under an organization
    // cannot land in a Personal folder, nor the other way round.
    const folders = db
      .from("library_folders")
      .select("id")
      .eq("user_id", userId)
      .eq("library_kind", destination.library_kind as string);
    const { data, error } = await (
      workspaceOrgId
        ? folders.eq("org_id", workspaceOrgId)
        : folders.is("org_id", null)
    ).in("id", folderIds);
    if (error) return internalFailure(error);
    if ((data ?? []).length !== folderIds.length) {
      return failure(404, { detail: "Folder not found" });
    }
    return { ok: true };
  }

  if (
    manifest.purpose === "document_version_create" ||
    manifest.purpose === "document_version_replace"
  ) {
    const documentId = destination.document_id as string;
    const { data: document, error } = await db
      .from("documents")
      .select("id, user_id, project_id, org_id, skill_id")
      .eq("id", documentId)
      .maybeSingle();
    if (error) return internalFailure(error);
    if (!document) return failure(404, { detail: "Document not found" });
    const access = await ensureDocAccess(document, userId, userEmail, db);
    // Split, the way the project branch above already splits: no verdict at
    // all is a 404, and a caller who can open the document but not write to
    // it is refused by name. Collapsing both into 404 told every Viewer
    // their document had disappeared the moment they tried to upload.
    if (!access.ok) return failure(404, { detail: "Document not found" });
    if (!can(access.projectRole, "content.edit"))
      return failure(403, {
        detail: "You do not have permission to edit content in this project.",
      });
    const authorized = { ok: true as const, skillId: document.skill_id };
    if (manifest.purpose === "document_version_create") return authorized;
    if (!canManageDocument(access, document))
      return failure(403, {
        detail: "You do not have permission to replace this version.",
      });

    const { data: version, error: versionError } = await db
      .from("document_versions")
      .select("id, file_type, deleted_at")
      .eq("id", destination.version_id as string)
      .eq("document_id", documentId)
      .maybeSingle();
    if (versionError) return internalFailure(versionError);
    if (!version || version.deleted_at) {
      return failure(404, { detail: "Version not found" });
    }
    if (
      version.file_type &&
      version.file_type !== manifest.files[0].file_type
    ) {
      return failure(400, {
        detail: `Uploaded file type (${manifest.files[0].file_type}) does not match version type (${version.file_type}).`,
      });
    }
    return authorized;
  }

  // Current skill assets and queued legacy references share one permission
  // check. The worker uses the authorized skill's workspace for the new row.
  const skillId = destination.skill_id as string;
  const { data: skill, error } = await db
    .from("skills")
    .select("id, user_id, type")
    .eq("id", skillId)
    .maybeSingle();
  if (error) return internalFailure(error);
  if (!skill || (manifest.purpose === "document_create" && skill.type !== "assistant")) {
    return failure(404, { detail: "Skill not found or not editable" });
  }

  const skillAccess = await validateSkillAssetAccess(skillId, userId, userEmail, db);
  if (!skillAccess.ok) return skillAccess;
  if (skill.type === "tabular") {
    return failure(400, {
      detail: "Assets are only supported for assistant skills",
    });
  }

  // Compatibility validation for in-flight sessions created by the previous
  // release. New clients use document_version_create.
  if (manifest.purpose === "skill_reference_replace") {
    const { data: asset, error: assetError } = await db
      .from("documents")
      .select("id")
      .eq("id", destination.reference_id as string)
      .eq("skill_id", skillId)
      .maybeSingle();
    if (assetError) return internalFailure(assetError);
    if (!asset) return failure(404, { detail: "Asset not found" });
  }
  return skillAccess;
}
