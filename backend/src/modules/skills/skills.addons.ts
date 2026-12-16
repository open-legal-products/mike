import { createDocumentVersion } from "../documents/documents.service";
// Business logic + data access for the skill ADD-ON CATALOG — the
// read-only `mike_skills` rows (distribution = "addon") a user can browse
// and import into their own `skills` table.
//
// This is a topic file of the skills module: it takes an explicit `Db`,
// returns typed `ServiceResult`s, and never imports express or touches
// req/res. The thin handlers in skillAddons.routes.ts map the results onto
// status codes. Its functions are re-exported by name from
// skills.service.ts, the module facade.

import crypto from "crypto";
import { AppError } from "../../lib/appError";
import type { Db } from "../../lib/supabase";
import { requestsActAsUser } from "../../lib/requestAccessMode";
import { downloadFile, storageKey, uploadFile } from "../../lib/storage";
import { enqueueStorageCleanup } from "../../lib/dbq/enqueue";
import { chunkArray } from "../../lib/arrays";
import {
  contentTypeForDocumentType,
  shouldConvertToPdf,
} from "../../lib/documentTypes";
import { contentSha256 } from "../../lib/documentVersions";
import { convertedPdfKey } from "../../lib/convert";
import {
  loadDocumentDisplay,
  prepareDocumentDisplay,
  type DocumentDisplayPayload,
} from "../../lib/documentDisplay";
import {
  failure,
  internalFailure,
  ok,
  type ServiceFailure,
  type ServiceResult,
} from "../../lib/serviceResult";

// The catalog columns the list endpoint projects. Kept as one string so the
// select list stays byte-identical to the pre-move query.
const ADDON_LIST_COLUMNS =
  "id, skill_key, pack_key, pack_title, pack_description, pack_version, version, title, description, type, contributors, language, practice, jurisdictions, active, updated_at";

// PostgREST filters travel in the query string (and PostgREST echoes them back
// in Content-Location), so an unbounded `in.(...)` list grows with the catalog
// until a proxy rejects the request or response. 50 UUIDs keep it under ~2 KB.
const ASSET_LOOKUP_BATCH_SIZE = 50;

type AddonAssetRow = {
  id: string;
  mike_skill_id: string;
  filename: string;
  file_type: string | null;
  size_bytes: number | null;
  created_at: string;
};

/** A catalog row as sent to the client: `skill_key` renamed to `addon_key`. */
export type SkillAddonSummary = Record<string, unknown>;

/**
 * List the active add-on catalog, optionally narrowed to one skill type,
 * with each assistant add-on's assets attached.
 */
export async function listSkillAddons(
  db: Db,
  params: { type: string | null },
): Promise<ServiceResult<SkillAddonSummary[]>> {
  let query = db
    .from("mike_skills")
    .select(ADDON_LIST_COLUMNS)
    .eq("distribution", "addon")
    .eq("active", true);
  if (params.type === "assistant" || params.type === "tabular")
    query = query.eq("type", params.type);
  const { data, error } = await query.order("title", { ascending: true });
  if (error) return internalFailure(error);
  const addons = (data ?? []) as Record<string, unknown>[];
  const assistantIds = addons
    .filter((addon) => addon.type === "assistant")
    .map((addon) => addon.id as string);
  // Each add-on's assets land in exactly one batch, so per-batch ordering by
  // created_at is enough to keep every add-on's asset list ordered.
  const assets: AddonAssetRow[] = [];
  for (const batch of chunkArray(assistantIds, ASSET_LOOKUP_BATCH_SIZE)) {
    const { data, error: assetsError } = await db
      .from("mike_skill_assets")
      .select("id, mike_skill_id, filename, file_type, size_bytes, created_at")
      .in("mike_skill_id", batch)
      .order("created_at", { ascending: true });
    if (assetsError) return internalFailure(assetsError);
    assets.push(...((data ?? []) as AddonAssetRow[]));
  }
  const assetsByAddon = new Map<string, AddonAssetRow[]>();
  for (const asset of assets) {
    const current = assetsByAddon.get(asset.mike_skill_id) ?? [];
    current.push(asset);
    assetsByAddon.set(asset.mike_skill_id, current);
  }
  return ok(
    addons.map(({ skill_key, ...addon }) => ({
      ...addon,
      addon_key: skill_key,
      assets: (assetsByAddon.get(addon.id as string) ?? []).map(
        ({ mike_skill_id: _skillId, ...asset }) => asset,
      ),
    })),
  );
}

/**
 * Resolve the display bytes for one asset of an assistant add-on. The caller
 * streams the payload; a missing add-on, asset, or object is a 404.
 */
export async function loadSkillAddonAssetDisplay(
  db: Db,
  params: { addonId: string; assetId: string },
): Promise<ServiceResult<DocumentDisplayPayload>> {
  const { data: addon, error: addonError } = await db
    .from("mike_skills")
    .select("id, type")
    .eq("id", params.addonId)
    .eq("distribution", "addon")
    .eq("active", true)
    .maybeSingle();
  if (addonError) return internalFailure(addonError);
  if (!addon || addon.type !== "assistant") {
    return failure("not_found", "Add-on not found");
  }

  // A signed-in user cannot read storage keys; the database hands the key
  // of an active add-on's file to the backend (get_skill_addon_asset_files).
  const { data: asset, error: assetError } =
    requestsActAsUser()
      ? await db
          .rpc("get_skill_addon_asset_files", {
            p_addon_id: addon.id,
            p_asset_id: params.assetId,
          })
          .maybeSingle<{
            id: string;
            filename: string;
            file_type: string;
            storage_path: string;
          }>()
      : await db
          .from("mike_skill_assets")
          .select("id, filename, file_type, storage_path")
          .eq("id", params.assetId)
          .eq("mike_skill_id", addon.id)
          .maybeSingle();
  if (assetError) return internalFailure(assetError);
  if (!asset) {
    return failure("not_found", "Asset not found");
  }

  try {
    const display = await loadDocumentDisplay({
      filename: asset.filename,
      fileType: asset.file_type,
      storagePath: asset.storage_path,
    });
    if (!display) {
      return failure("not_found", "Asset not found in storage");
    }
    return ok(display);
  } catch (error) {
    return internalFailure(error);
  }
}

/** One catalog row in full, with its assistant assets attached. */
export async function getSkillAddon(
  db: Db,
  params: { addonId: string },
): Promise<ServiceResult<Record<string, unknown>>> {
  const { data, error } = await db
    .from("mike_skills")
    .select("*")
    .eq("id", params.addonId)
    .eq("distribution", "addon")
    .eq("active", true)
    .maybeSingle();
  if (error || !data) {
    return failure("not_found", "Add-on not found");
  }
  let assets = null;
  if (data.type === "assistant") {
    const { data: assistantAssets, error: assetsError } = await db
      .from("mike_skill_assets")
      .select("id, filename, file_type, size_bytes, created_at")
      .eq("mike_skill_id", data.id)
      .order("created_at", { ascending: true });
    if (assetsError) {
      return internalFailure(assetsError);
    }
    assets = assistantAssets;
  }
  const { skill_key, ...addon } = data;
  return ok({
    ...addon,
    addon_key: skill_key,
    assets: assets ?? [],
  });
}

/** The skill payload returned to the client after a successful import. */
// The freshly inserted `skills` row, handed back RAW. Serializing it is the
// route's job, through the same withDatabaseSkill the skills facade uses
// for GET /skills/:id — rebuilding the shape here is what let it drift.
export type ImportedSkill = Record<string, unknown> & {
  id: string;
  user_id: string | null;
};

// Copying the add-on's assets can fail after the skill row exists. That
// path is its own failure kind because it answers 500 with a SPECIFIC detail
// ("Failed to copy add-on assets") rather than the opaque internal-error body
// `sendServiceFailure` produces for kind "error".
export type SkillAddonImportFailure =
  | ServiceFailure
  | {
      ok: false;
      kind: "assets_copy_failed";
      detail: string;
      /** What went wrong, for the route's report; never for the response. */
      error: AppError;
    };

export type ImportSkillAddonResult =
  | { ok: true; data: ImportedSkill }
  | SkillAddonImportFailure;

/**
 * Copy a catalog add-on into the caller's own skills, duplicating any
 * assistant assets into their document library.
 */
export async function importSkillAddon(
  db: Db,
  params: { addonId: string; userId: string },
): Promise<ImportSkillAddonResult> {
  const { userId } = params;
  const { data: addon, error: addonError } = await db
    .from("mike_skills")
    .select("*")
    .eq("id", params.addonId)
    .eq("distribution", "addon")
    .eq("active", true)
    .maybeSingle();
  // A failed lookup is not the same as a missing add-on; reporting 404 for both
  // told the user to stop retrying a request that might well succeed.
  if (addonError) return internalFailure(addonError);
  if (!addon) return failure("not_found", "Add-on not found");

  const { data: skill, error } = await db
    .from("skills")
    .insert({
      user_id: userId,
      title: addon.title,
      type: addon.type,
      prompt_md: addon.prompt_md,
      columns_config: addon.columns_config,
      // Catalog rows may omit these; fall back to the skills
      // column defaults rather than inserting explicit nulls.
      language: addon.language ?? "English",
      practice: addon.practice ?? "General Transactions",
      jurisdictions: addon.jurisdictions ?? ["General"],
    })
    .select("*")
    .single();
  if (error || !skill) {
    return internalFailure(
      error ?? new Error("Skill add-on import returned no data"),
    );
  }

  const createdStoragePaths: string[] = [];
  try {
    const { data: assets, error: assetsError } =
      addon.type !== "assistant"
        ? { data: [], error: null }
        : requestsActAsUser()
          ? ((await db.rpc("get_skill_addon_asset_files", {
              p_addon_id: addon.id,
            })) as {
              data: {
                filename: string;
                file_type: string;
                storage_path: string;
                size_bytes: number | null;
              }[] | null;
              error: unknown;
            })
          : await db
              .from("mike_skill_assets")
              .select("filename, file_type, storage_path, size_bytes")
              .eq("mike_skill_id", addon.id)
              .order("created_at", { ascending: true });
    if (assetsError) throw assetsError;
    for (const asset of assets ?? []) {
      const bytes = await downloadFile(asset.storage_path);
      if (!bytes) throw new Error(`Asset '${asset.filename}' is unavailable`);
      const documentId = crypto.randomUUID();
      const versionId = crypto.randomUUID();
      const contentHash = contentSha256(bytes);
      const sourcePath = storageKey(userId, documentId, asset.filename);
      await uploadFile(
        sourcePath,
        bytes,
        contentTypeForDocumentType(asset.file_type),
      );
      createdStoragePaths.push(sourcePath);
      let pdfStoragePath: string | null = null;
      if (shouldConvertToPdf(asset.file_type)) {
        const display = await prepareDocumentDisplay({
          filename: asset.filename,
          fileType: asset.file_type,
          sourceBytes: bytes,
        });
        pdfStoragePath = convertedPdfKey(userId, documentId);
        await uploadFile(
          pdfStoragePath,
          display.bytes.buffer.slice(
            display.bytes.byteOffset,
            display.bytes.byteOffset + display.bytes.byteLength,
          ) as ArrayBuffer,
          display.contentType,
        );
        createdStoragePaths.push(pdfStoragePath);
      }
      const { error: documentError } = await db.from("documents").insert({
        id: documentId,
        skill_id: skill.id,
        user_id: userId,
        status: "processing",
        library_kind: "skill_asset",
      });
      if (documentError) throw documentError;
      const { error: versionError } = await createDocumentVersion(db, {
          id: versionId,
          document_id: documentId,
          storage_path: sourcePath,
          pdf_storage_path: pdfStoragePath,
          source: "upload",
          version_number: 1,
          filename: asset.filename,
          file_type: asset.file_type,
          size_bytes: asset.size_bytes ?? bytes.byteLength,
          content_sha256: contentHash,
        });
      if (versionError) throw versionError;
      const { error: readyError } = await db
        .from("documents")
        .update({
          status: "ready",
          updated_at: new Date().toISOString(),
        })
        .eq("id", documentId);
      if (readyError) throw readyError;
    }
  } catch (error) {
    // Rollback order matters: drop the skill row first, so nothing can
    // reference the half-made copies, then hand the object deletes to the
    // durable storage.cleanup job. A Promise.all of best-effort
    // deletes died with the request — a restart mid-loop, or a single
    // storage error, leaked every copy made so far with no row left
    // pointing at them. The job retries until they are actually gone.
    await db
      .from("skills")
      .delete()
      .eq("id", skill.id)
      .eq("user_id", userId);
    await enqueueStorageCleanup(db, createdStoragePaths);
    // The storage or database failure is the cause: its code reaches
    // Sentry as failure_code, where the bare detail string said nothing.
    return {
      ok: false,
      kind: "assets_copy_failed",
      detail: "Failed to copy add-on assets",
      error: new AppError(
        "skills.addon_failed",
        "Skill add-on assets could not be copied",
        { cause: error },
      ),
    };
  }

  return ok(skill as ImportedSkill);
}
