import { readFile } from "fs/promises";
import { contentTypeForDocumentType } from "./documentTypes";
import { storageEnabled, uploadFile } from "./storage";
import {
  prepareWorkflowCatalog,
  removePreparedWorkflowCatalog,
  validateWorkflowCatalogDocument,
  WorkflowSourceError,
  type WorkflowCatalogSourceOptions,
  type WorkflowCatalogSourceWorkflow,
} from "./workflowCatalogSource";
import type { Db } from "./supabase";

export type WorkflowCatalogSyncResult = {
  workflows: number;
  assets: number;
  sourceCommit: string;
};

/**
 * The object store refused a workflow asset with HTTP 402 (Payment Required).
 * Supabase Storage answers this while the install's own project is restricted
 * for exceeding its plan quota, and an S3-compatible store while its account
 * is suspended for billing. Only the install's operator can lift that, so the
 * sync job tells them plainly.
 */
export class WorkflowAssetStorageRestrictedError extends Error {
  constructor(cause: unknown) {
    super(
      "Mike workflow sync stopped: object storage refused a workflow asset " +
        "with HTTP 402 (Payment Required). The storage account or Supabase " +
        "project this install uses is restricted, usually because it is over " +
        "its plan quota or has an unpaid bill. Restore it with the storage " +
        "provider, then run the sync again. The workflow catalog was not changed.",
      { cause },
    );
    this.name = "WorkflowAssetStorageRestrictedError";
  }
}

/** The HTTP status both storage adapters put on a refused request. */
function storageHttpStatus(error: unknown): number | null {
  if (!error || typeof error !== "object") return null;
  const { status, statusCode, $metadata } = error as {
    status?: unknown;
    statusCode?: unknown;
    $metadata?: { httpStatusCode?: unknown };
  };
  const value = Number(status ?? statusCode ?? $metadata?.httpStatusCode);
  return Number.isInteger(value) ? value : null;
}

function metadataWithoutTemporaryAssets(
  workflow: WorkflowCatalogSourceWorkflow,
  assets: Array<{
    filename: string;
    file_type: string;
    storage_path: string;
    size_bytes: number;
    content_hash: string;
  }>,
) {
  const { assets: _assets, ...metadata } = workflow;
  return { ...metadata, assets };
}

export async function syncWorkflowCatalog(
  db: Db,
  options: WorkflowCatalogSourceOptions = {},
): Promise<WorkflowCatalogSyncResult> {
  const prepared = await prepareWorkflowCatalog(options);
  try {
    const document = validateWorkflowCatalogDocument(
      JSON.parse(await readFile(prepared.catalogPath, "utf8")) as unknown,
    );
    let assetCount = 0;
    const databaseWorkflows = [];
    const hasAssets = document.workflows.some(
      (workflow) => workflow.assets.length > 0,
    );
    if (hasAssets && !storageEnabled) {
      throw new Error(
        "Workflow assets require configured S3-compatible storage",
      );
    }

    for (const workflow of document.workflows) {
      const databaseAssets = [];
      for (const asset of workflow.assets) {
        if (storageEnabled) {
          const storagePath =
            `mike-workflows/${workflow.workflow_key}/` +
            `${asset.content_hash}/${asset.filename}`;
          const bytes = await readFile(asset.temporary_path);
          await uploadFile(
            storagePath,
            bytes.buffer.slice(
              bytes.byteOffset,
              bytes.byteOffset + bytes.byteLength,
            ) as ArrayBuffer,
            contentTypeForDocumentType(asset.file_type),
          ).catch((error: unknown) => {
            if (storageHttpStatus(error) === 402) {
              throw new WorkflowAssetStorageRestrictedError(error);
            }
            // `operation` is what the Sentry privacy boundary reads off the
            // cause chain as storage_operation, so the event says which step
            // of the sync failed. The asset's key and name stay off it.
            throw Object.assign(
              new Error("Workflow asset upload failed", { cause: error }),
              { operation: "upload" as const },
            );
          });
          databaseAssets.push({
            filename: asset.filename,
            file_type: asset.file_type,
            storage_path: storagePath,
            size_bytes: asset.size_bytes,
            content_hash: asset.content_hash,
          });
          assetCount += 1;
        }
      }
      databaseWorkflows.push(
        metadataWithoutTemporaryAssets(workflow, databaseAssets),
      );
    }

    const { error } = await db.rpc("replace_mike_workflows", {
      p_source_commit: document.source_commit,
      p_workflows: databaseWorkflows,
    });
    if (error) throw error;

    return {
      workflows: databaseWorkflows.length,
      assets: assetCount,
      sourceCommit: document.source_commit,
    };
  } finally {
    await removePreparedWorkflowCatalog(prepared);
  }
}

export type WorkflowCatalogSyncOutcome =
  | { outcome: "synced"; result: WorkflowCatalogSyncResult }
  | { outcome: "kept"; workflows: number; error: WorkflowSourceError };

/** Only active rows are a catalog the backend can serve. */
async function existingWorkflowCount(db: Db): Promise<number> {
  const { count, error } = await db
    .from("mike_workflows")
    .select("id", { count: "exact", head: true })
    .eq("active", true);
  return error ? 0 : (count ?? 0);
}

/**
 * Sync the catalog, but do not fail an install that already has one because
 * GitHub would not serve the source this time: the replace is transactional,
 * so the previous catalog is intact and the backend can start on it. Every
 * other failure, and any failure with no catalog to fall back on, is thrown.
 */
export async function syncWorkflowCatalogOrKeepExisting(
  db: Db,
  options: WorkflowCatalogSourceOptions = {},
): Promise<WorkflowCatalogSyncOutcome> {
  try {
    return { outcome: "synced", result: await syncWorkflowCatalog(db, options) };
  } catch (error) {
    if (!(error instanceof WorkflowSourceError)) throw error;
    const workflows = await existingWorkflowCount(db);
    if (workflows === 0) throw error;
    return { outcome: "kept", workflows, error };
  }
}
