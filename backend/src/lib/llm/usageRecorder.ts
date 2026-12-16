// Records the tokens of every model call, for the Usage pages.
//
// streamWithProvider and completeWithProvider (providers.ts) hand each
// call's usage here, whichever model layer ran it. Nothing here may fail or
// slow a model call: a call only adds its counts to an in-memory total, and
// the totals are written in one database call every few seconds (and when
// the process stops). A write that fails is logged and its batch is kept
// for the next one, a few times, then dropped.
//
// A kept batch is sent again exactly as it was, under the id it had: the
// database adds a batch once (record_api_key_usage), so a write that
// committed but whose answer was lost is not counted twice. Requests made in
// the meantime wait in a batch of their own.

import { randomUUID } from "node:crypto";
import { createServerSupabase, type Db } from "../supabase";
import { log, tpl } from "../log";
import { safeError } from "../safeError";
import { getConfiguredModel } from "./registry";
import { providerForModel } from "./models";
import { isCliAccountMarker, isCliAccountProvider } from "../providerAuth/types";
import { configuredModelKeySource, keySourceFor } from "./providerConfig";
import { usageTokensOf } from "./modelPrices";
import type {
  ApiKeyName,
  TokenUsage,
  UsageContext,
  UserApiKeys,
} from "./types";

/** Whose key a call ran on, as the usage rows name it. */
export type UsageKeySource = "user" | "org" | "env";

export type UsageRow = {
  user_id: string;
  org_id: string | null;
  /** UTC day, YYYY-MM-DD. */
  day: string;
  model: string;
  provider: string;
  key_source: UsageKeySource;
  surface: string;
  requests: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
};

/** Totals sent to the database in one call. */
type Batch = {
  /** The same every time the batch is sent: the database adds it once. */
  id: string;
  rows: UsageRow[];
  failedWrites: number;
};

export const USAGE_FLUSH_INTERVAL_MS = 5_000;
/**
 * Distinct totals held between writes, a batch awaiting another send
 * included; past it, new kinds wait for room.
 */
export const MAX_BUFFERED_USAGE_ROWS = 5_000;
/** Writes a batch may fail before it is dropped. */
export const MAX_FAILED_USAGE_WRITES = 3;

let buffered = new Map<string, UsageRow>();
/** The batch a failed write left: sent again, unchanged, before anything newer. */
let unwritten: Batch | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let flushing: Promise<void> | null = null;
let droppedSinceLastWarning = 0;
let writeRows: (rows: UsageRow[], batchId: string) => Promise<void> = writeToDatabase;

/** Whose key a call to `model` sends (see keySourceFor). */
export function usageKeySource(model: string, apiKeys?: UserApiKeys): UsageKeySource {
  const configured = getConfiguredModel(model);
  const provider = configured ? null : providerForModel(model);
  const source = configured
    ? configuredModelKeySource(configured, apiKeys)
    : provider === "ollama" || provider === "openai-compatible"
      ? "deployment"
      : keySourceFor(apiKeys, provider as ApiKeyName);
  return source === "deployment" ? "env" : source;
}

/**
 * Count one model request's tokens. Never throws and never waits: the
 * totals are written later.
 */
export function recordModelUsage(args: {
  context: UsageContext;
  model: string;
  apiKeys?: UserApiKeys;
  usage: TokenUsage;
  at?: Date;
}): void {
  try {
    const tokens = usageTokensOf(args.usage);
    const baseProvider = providerForModel(args.model);
    const provider =
      isCliAccountProvider(baseProvider) &&
      isCliAccountMarker(args.apiKeys?.[baseProvider])
        ? `${baseProvider}-cli`
        : baseProvider;
    const row: UsageRow = {
      user_id: args.context.userId,
      org_id: args.context.orgId ?? null,
      day: (args.at ?? new Date()).toISOString().slice(0, 10),
      model: args.model.slice(0, 200),
      provider,
      key_source: usageKeySource(args.model, args.apiKeys),
      surface: args.context.surface,
      requests: 1,
      input_tokens: tokens.inputTokens,
      output_tokens: tokens.outputTokens,
      cache_read_tokens: tokens.cacheReadTokens,
      cache_write_tokens: tokens.cacheWriteTokens,
    };
    add(row);
    schedule();
  } catch (error) {
    // Recording is never worth failing the call it describes.
    log.warn("usage", "could not count a model call", safeError(error));
  }
}

function keyOf(row: UsageRow): string {
  return [
    row.user_id,
    row.org_id ?? "",
    row.day,
    row.model,
    row.provider,
    row.key_source,
    row.surface,
  ].join("\n");
}

function add(row: UsageRow): void {
  const key = keyOf(row);
  const existing = buffered.get(key);
  if (existing) {
    existing.requests += row.requests;
    existing.input_tokens += row.input_tokens;
    existing.output_tokens += row.output_tokens;
    existing.cache_read_tokens += row.cache_read_tokens;
    existing.cache_write_tokens += row.cache_write_tokens;
    return;
  }
  if (buffered.size + (unwritten?.rows.length ?? 0) >= MAX_BUFFERED_USAGE_ROWS) {
    droppedSinceLastWarning += 1;
    return;
  }
  buffered.set(key, row);
}

function schedule(): void {
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    void flushModelUsage();
  }, USAGE_FLUSH_INTERVAL_MS);
  // Pending totals must not hold a finished process open.
  timer.unref?.();
}

/**
 * Write what has been counted since the last write. Resolves once written
 * (or failed and kept for later); never rejects. Shutdown awaits it.
 */
export function flushModelUsage(): Promise<void> {
  if (flushing) return flushing.then(() => flushModelUsage());
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  if (!unwritten && !buffered.size) {
    warnDropped();
    return Promise.resolve();
  }
  flushing = (async () => {
    try {
      // The batch a failed write left goes first, and alone: a newer one
      // would most likely fail the same way.
      if (unwritten && !(await send(unwritten))) return;
      if (!buffered.size) return;
      const batch: Batch = { id: randomUUID(), rows: [...buffered.values()], failedWrites: 0 };
      buffered = new Map();
      await send(batch);
    } finally {
      warnDropped();
      flushing = null;
    }
  })();
  return flushing;
}

/**
 * One send of a batch; true once the database has it. A batch that failed
 * is kept whole for the next flush, under the same id, or dropped after
 * MAX_FAILED_USAGE_WRITES sends.
 */
async function send(batch: Batch): Promise<boolean> {
  try {
    await writeRows(batch.rows, batch.id);
    unwritten = null;
    return true;
  } catch (error) {
    batch.failedWrites += 1;
    const kept = batch.failedWrites < MAX_FAILED_USAGE_WRITES;
    unwritten = kept ? batch : null;
    if (!kept) droppedSinceLastWarning += batch.rows.length;
    log.warn(
      tpl`[usage] could not write ${batch.rows.length} usage totals; ${kept ? batch.rows.length : 0} kept for the next write`,
      safeError(error),
    );
    if (kept || buffered.size) schedule();
    return false;
  }
}

function warnDropped(): void {
  if (!droppedSinceLastWarning) return;
  log.warn(tpl`[usage] dropped ${droppedSinceLastWarning} usage totals`);
  droppedSinceLastWarning = 0;
}

async function writeToDatabase(
  rows: UsageRow[],
  batchId: string,
  db: Db = createServerSupabase(),
): Promise<void> {
  const { error } = await db.rpc("record_api_key_usage", { p_batch_id: batchId, p_rows: rows });
  if (error) throw new Error("record_api_key_usage failed", { cause: error });
}

/** Tests only: where totals are written, and an empty buffer. */
export function setUsageWriterForTests(
  writer: ((rows: UsageRow[], batchId: string) => Promise<void>) | null,
): void {
  writeRows = writer ?? writeToDatabase;
  buffered = new Map();
  unwritten = null;
  droppedSinceLastWarning = 0;
  if (timer) clearTimeout(timer);
  timer = null;
  flushing = null;
}

/** Tests only: the totals waiting to be written, a batch to send again first. */
export function bufferedUsageForTests(): UsageRow[] {
  return [...(unwritten?.rows ?? []), ...buffered.values()].map((row) => ({ ...row }));
}
