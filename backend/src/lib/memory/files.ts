import { chunkArray } from "../arrays";
import { ID_FILTER_BATCH_SIZE } from "../batchedQuery";
import { createHash } from "node:crypto";
import { AppError } from "../appError";
import type { Db } from "../dbq/types";
import { requestsActAsUser } from "../requestAccessMode";

export const MEMORY_MAX_BYTES = 16 * 1024;

export type MemoryScope = "user" | "project";
export type MemoryStatus = "idle" | "scheduled" | "processing" | "failed";
export type MemorySource = "manual" | "curator";
export type MemorySurface = "chat" | "word" | "tabular";

export type MemoryCurrent = {
  enabled: boolean;
  content: string;
  revision: number;
  hash: string | null;
  updated_at: string | null;
  updated_by: string | null;
  source: MemorySource | "wipe" | "settings" | null;
  status: MemoryStatus;
  status_updated_at: string;
};

export type MemoryFileRow = {
  id: string;
  scope: MemoryScope;
  user_id: string | null;
  project_id: string | null;
  /**
   * For a person's own file: the organization whose workspace it is their
   * memory for, or null for Personal. A person has one per workspace.
   */
  org_id?: string | null;
  enabled: boolean;
  epoch: number | string;
  revision: number | string;
  learning_cutoff_at: string;
  content: string;
  content_sha256: string | null;
  size_bytes: number;
  last_source_job_id: string | null;
  status: MemoryStatus;
  last_error_code: string | null;
  last_source: MemorySource | "wipe" | "settings" | null;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
};

// Each class names its failure with a closed-vocabulary `kind` (AppError) so
// a report carries `error_kind` while the message stays in the process.
export class MemoryValidationError extends AppError {
  constructor(message: string, options?: { cause?: unknown }) {
    super("memory.validation", message, options);
  }
}
export class MemoryRevisionConflictError extends AppError {
  constructor(message: string, options?: { cause?: unknown }) {
    super("memory.revision_conflict", message, options);
  }
}
export class MemoryDisabledError extends AppError {
  constructor(message: string, options?: { cause?: unknown }) {
    super("memory.disabled", message, options);
  }
}
export class MemoryJobSupersededError extends AppError {
  constructor(message: string, options?: { cause?: unknown }) {
    super("memory.job_superseded", message, options);
  }
}
export class MemoryEpochSupersededError extends AppError {
  constructor(message: string, options?: { cause?: unknown }) {
    super("memory.epoch_superseded", message, options);
  }
}
export class MemoryConversationNotQuietError extends AppError {
  constructor(message: string, options?: { cause?: unknown }) {
    super("memory.conversation_not_quiet", message, options);
  }
}

function numberValue(value: number | string): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function normalizeMemoryMarkdown(value: unknown): string {
  if (typeof value !== "string") {
    throw new MemoryValidationError("content must be a string");
  }
  const normalized = value
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => {
      if (/^[ \t]*$/.test(line)) return "";
      const trailing = line.match(/[ \t]+$/)?.[0];
      if (!trailing) return line;
      const hardBreak = trailing.replace(/\t/g, "").length >= 2;
      return `${line.slice(0, -trailing.length)}${hardBreak ? "  " : ""}`;
    })
    .join("\n");
  if (/\0|[\x01-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(normalized)) {
    throw new MemoryValidationError("content contains unsupported characters");
  }
  if (
    /<\s*\/?\s*(?:script|iframe|object|embed|form|input|button|svg|math|style|link|meta|base)\b/i.test(
      normalized,
    ) ||
    /<[^>]+\bon[a-z]+\s*=/i.test(normalized) ||
    /<[^>]+\b(?:href|src|xlink:href)\s*=\s*["']?\s*(?:javascript\s*:|data\s*:\s*text\/html)/i.test(
      normalized,
    )
  ) {
    throw new MemoryValidationError("content contains executable HTML");
  }
  if (Buffer.byteLength(normalized, "utf8") > MEMORY_MAX_BYTES) {
    throw new MemoryValidationError(
      `content must be ${MEMORY_MAX_BYTES} bytes or fewer`,
    );
  }
  return normalized;
}

function memoryHash(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

/** Postgres "undefined column" / PostgREST "no such function": a database
 * that has not yet run the per-workspace memory migration. */
function isMissingWorkspaceMemorySchema(error: {
  code?: string | null;
}): boolean {
  return (
    error.code === "42703" ||
    error.code === "PGRST204" ||
    error.code === "PGRST202" ||
    error.code === "42883"
  );
}

/**
 * A person's own memory file for one workspace: `orgId` names a team
 * organization, null is Personal. Created on first touch.
 *
 * Throws for an organization the person does not belong to: a workspace
 * memory exists only with the membership.
 */
async function ensureUserMemoryFile(
  db: Db,
  userId: string,
  orgId: string | null,
): Promise<MemoryFileRow> {
  const lookup = db
    .from("memory_files")
    .select("*")
    .eq("scope", "user")
    .eq("user_id", userId);
  const { data: existing, error: readError } = await (
    orgId ? lookup.eq("org_id", orgId) : lookup.is("org_id", null)
  ).maybeSingle();
  if (readError) {
    // Before the migration there is one file per person and no workspaces.
    if (!orgId && isMissingWorkspaceMemorySchema(readError))
      return ensureOwnerMemoryFile(db, "user", userId);
    throw new Error("Failed to load memory settings");
  }
  if (existing) return existing as MemoryFileRow;

  const { data, error } = await db.rpc("ensure_user_memory_file", {
    p_user_id: userId,
    p_org_id: orgId,
  });
  if (error) {
    if (!orgId && isMissingWorkspaceMemorySchema(error))
      return ensureOwnerMemoryFile(db, "user", userId);
    throw new Error("Failed to create memory settings");
  }
  const created = Array.isArray(data) ? data[0] : data;
  if (!created) throw new Error("Failed to create memory settings");
  return created as MemoryFileRow;
}

/**
 * The memory file for an owner, created on first touch. For a person's own
 * memory, `orgId` chooses the workspace (null: Personal); a project has one
 * file wherever it is.
 */
export async function ensureMemoryFile(
  db: Db,
  scope: MemoryScope,
  ownerId: string,
  orgId: string | null = null,
): Promise<MemoryFileRow> {
  return scope === "user"
    ? ensureUserMemoryFile(db, ownerId, orgId)
    : ensureOwnerMemoryFile(db, scope, ownerId);
}

async function ensureOwnerMemoryFile(
  db: Db,
  scope: MemoryScope,
  ownerId: string,
): Promise<MemoryFileRow> {
  const ownerColumn = scope === "user" ? "user_id" : "project_id";
  const { data: existing, error: readError } = await db
    .from("memory_files")
    .select("*")
    .eq("scope", scope)
    .eq(ownerColumn, ownerId)
    .maybeSingle();
  if (readError) throw new Error("Failed to load memory settings");
  if (existing) return existing as MemoryFileRow;

  // A signed-in user (DB_ACCESS_MODE=user) cannot write memory files: a
  // project's file is created by ensure_project_memory_file, for anyone who
  // can open the project.
  if (requestsActAsUser() && scope === "project") {
    const { data: ensured, error: ensureError } = await db.rpc(
      "ensure_project_memory_file",
      { p_project_id: ownerId },
    );
    if (ensureError) throw new Error("Failed to create memory settings");
    const row = Array.isArray(ensured) ? ensured[0] : ensured;
    if (!row) throw new Error("Failed to create memory settings");
    return row as MemoryFileRow;
  }

  const { data, error } = await db
    .from("memory_files")
    .upsert(
      {
        scope,
        [ownerColumn]: ownerId,
        enabled: true,
      },
      { onConflict: ownerColumn, ignoreDuplicates: true },
    )
    .select("*")
    .maybeSingle();
  if (error) throw new Error("Failed to create memory settings");
  if (data) return data as MemoryFileRow;

  const { data: raced, error: racedError } = await db
    .from("memory_files")
    .select("*")
    .eq("scope", scope)
    .eq(ownerColumn, ownerId)
    .single();
  if (racedError || !raced) throw new Error("Failed to create memory settings");
  return raced as MemoryFileRow;
}

export async function getMemoryCurrent(
  db: Db,
  scope: MemoryScope,
  ownerId: string,
  orgId: string | null = null,
): Promise<{ current: MemoryCurrent; file: MemoryFileRow }> {
  const file = await ensureMemoryFile(db, scope, ownerId, orgId);
  return { file, current: memoryCurrentFromFile(file) };
}

/** The same file again, as it is now: same owner, same workspace. */
export async function getMemoryCurrentForFile(
  db: Db,
  file: Pick<MemoryFileRow, "scope" | "user_id" | "project_id" | "org_id">,
): Promise<{ current: MemoryCurrent; file: MemoryFileRow }> {
  return getMemoryCurrent(
    db,
    file.scope,
    (file.user_id ?? file.project_id) as string,
    file.scope === "user" ? (file.org_id ?? null) : null,
  );
}

function memoryCurrentFromFile(file: MemoryFileRow): MemoryCurrent {
  const hasContent = !!file.content_sha256;
  return {
    enabled: file.enabled,
    content: file.content ?? "",
    // A monotonic change token, not a stored version: a destructive wipe
    // empties the body but advances it, so a draft loaded before the wipe
    // cannot recreate erased content after disable/re-enable.
    revision: numberValue(file.revision),
    hash: file.content_sha256,
    updated_at: hasContent ? (file.updated_at ?? null) : null,
    updated_by: hasContent ? (file.updated_by ?? null) : null,
    source: hasContent ? (file.last_source ?? null) : null,
    status: file.status,
    status_updated_at: file.updated_at,
  };
}

export async function writeMemoryFile(args: {
  db: Db;
  file: MemoryFileRow;
  content: string;
  expectedRevision: number;
  source: MemorySource;
  updatedBy: string | null;
  sourceSurface?: MemorySurface | null;
  sourceChatId?: string | null;
  sourceJobId?: string | null;
  consolidationStateId?: string | null;
  consolidationGeneration?: number | null;
  conversationGeneration?: number | null;
  sourceEpoch?: number | null;
  expectedEpoch?: number | null;
}): Promise<{ current: MemoryCurrent; applied: boolean }> {
  const content = normalizeMemoryMarkdown(args.content);
  const expectedRevision = numberValue(args.expectedRevision);
  // The row lock inside write_memory_file is the only place the enabled,
  // epoch, revision and unchanged-body decisions are made. A pre-check here
  // would be a second copy of those rules evaluated outside the lock: it
  // could only ever disagree with the authoritative answer, and skipping the
  // RPC for an unchanged body also skipped the job receipt that makes a
  // retried curator job idempotent.
  const expectedEpoch =
    args.expectedEpoch == null
      ? numberValue(args.file.epoch)
      : numberValue(args.expectedEpoch);
  const hash = memoryHash(content);

  const { data, error } = await args.db.rpc("write_memory_file", {
    p_memory_file_id: args.file.id,
    p_expected_revision: expectedRevision,
    p_expected_epoch: expectedEpoch,
    p_content: content,
    p_content_sha256: hash,
    p_size_bytes: Buffer.byteLength(content, "utf8"),
    p_source: args.source,
    p_updated_by: args.updatedBy,
    p_source_surface: args.sourceSurface ?? null,
    p_source_chat_id: args.sourceChatId ?? null,
    p_source_job_id: args.sourceJobId ?? null,
    p_consolidation_state_id: args.consolidationStateId ?? null,
    p_consolidation_generation: args.consolidationGeneration ?? null,
    p_conversation_generation: args.conversationGeneration ?? null,
    p_source_epoch: args.sourceEpoch ?? null,
  });
  if (error) {
    const message = error.message ?? "";
    if (message.includes("memory_conversation_not_quiet")) {
      throw new MemoryConversationNotQuietError(
        "Memory conversation is not quiet",
      );
    }
    if (
      message.includes("memory_epoch_conflict") ||
      message.includes("memory_scope_ineligible")
    ) {
      if (args.expectedEpoch != null) {
        throw new MemoryEpochSupersededError("Memory scope was reset");
      }
      throw new MemoryRevisionConflictError("Memory revision changed");
    }
    if (message.includes("memory_revision_conflict")) {
      throw new MemoryRevisionConflictError("Memory revision changed");
    }
    if (message.includes("memory_disabled")) {
      throw new MemoryDisabledError("Memory is disabled");
    }
    if (message.includes("memory_job_superseded")) {
      throw new MemoryJobSupersededError("Memory curator job was superseded");
    }
    throw new Error("Failed to save memory");
  }

  const result = Array.isArray(data) ? data[0] : data;
  const applied = result?.applied !== false;
  return {
    applied,
    current: (await getMemoryCurrentForFile(args.db, args.file)).current,
  };
}

export async function wipeMemoryFile(args: {
  db: Db;
  file: MemoryFileRow;
  /** null preserves the enabled value resolved under the RPC's row lock. */
  enabled: boolean | null;
  updatedBy: string | null;
  source?: "wipe" | "settings";
}): Promise<MemoryCurrent> {
  const { data, error } = await args.db.rpc("wipe_memory_file", {
    p_memory_file_id: args.file.id,
    p_enabled: args.enabled,
    p_updated_by: args.updatedBy,
    p_source: args.source ?? "wipe",
  });
  if (error) throw new Error("Failed to wipe memory");
  const result = Array.isArray(data) ? data[0] : data;
  return {
    enabled:
      typeof result?.effective_enabled === "boolean"
        ? result.effective_enabled
        : (args.enabled ?? args.file.enabled),
    content: "",
    revision:
      result?.new_revision == null
        ? numberValue(args.file.revision) + 1
        : numberValue(result.new_revision),
    hash: null,
    updated_at: null,
    updated_by: null,
    source: args.source ?? "wipe",
    status: "idle",
    status_updated_at:
      typeof result?.mutation_at === "string"
        ? result.mutation_at
        : new Date().toISOString(),
  };
}

/**
 * Empty many memory files: the bulk form of wipeMemoryFile for cleanup
 * paths (organization and account deletion). Ids go 50 per
 * wipe_memory_files call, which wipes each distinct id under its own row
 * lock exactly as wipe_memory_file does.
 *
 * That RPC is all-or-nothing per call: one bad id (deleted meanwhile, P0002)
 * rolls back the whole batch, where the old one-id-at-a-time loop had
 * already kept every wipe before the failure. To keep those partial-progress
 * semantics, a failed batch is retried id by id, in order, through
 * wipe_memory_file, and the first id that still fails ends the cleanup with
 * an error (as it did before). Returns nothing; throws on failure.
 */
export async function wipeMemoryFiles(
  db: Db,
  ids: string[],
  options: { enabled: boolean | null; source?: "wipe" | "settings" },
): Promise<void> {
  const args = {
    p_enabled: options.enabled,
    p_updated_by: null,
    p_source: options.source ?? "wipe",
  };
  for (const batch of chunkArray([...new Set(ids)], ID_FILTER_BATCH_SIZE)) {
    const { error } = await db.rpc("wipe_memory_files", { p_ids: batch, ...args });
    if (!error) continue;
    for (const id of batch) {
      const single = await db.rpc("wipe_memory_file", { p_memory_file_id: id, ...args });
      if (single.error) throw new Error("Failed to wipe memory", { cause: single.error });
    }
  }
}

export async function enableMemoryFile(
  db: Db,
  file: MemoryFileRow,
  updatedBy: string,
): Promise<MemoryCurrent> {
  if (file.enabled) {
    return (await getMemoryCurrentForFile(db, file)).current;
  }
  const { data, error } = await db.rpc("enable_memory_file", {
    p_memory_file_id: file.id,
    p_updated_by: updatedBy,
  });
  if (error) throw new Error("Failed to enable memory");
  const result = Array.isArray(data) ? data[0] : data;
  return {
    enabled: true,
    content: "",
    revision: numberValue(result?.new_revision ?? file.revision),
    hash: null,
    updated_at: null,
    updated_by: null,
    source: "settings",
    status: "idle",
    status_updated_at:
      typeof result?.mutation_at === "string"
        ? result.mutation_at
        : new Date().toISOString(),
  };
}
