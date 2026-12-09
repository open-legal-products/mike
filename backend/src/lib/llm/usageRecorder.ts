// Records the tokens of every model call, for the Usage pages.
//
// streamWithProvider and completeWithProvider (providers.ts) hand each
// call's usage here, whichever model layer ran it. Nothing here may fail or
// slow a model call: a call only adds its counts to an in-memory total, and
// the totals are written in one database call every few seconds (and when
// the process stops). A write that fails is logged and its totals are kept
// for the next one, a few times, then dropped.

import { createServerSupabase, type Db } from "../supabase";
import { log, tpl } from "../log";
import { safeError } from "../safeError";
import { getConfiguredModel } from "./registry";
import { providerForModel } from "./models";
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

type Pending = UsageRow & { failedWrites: number };

export const USAGE_FLUSH_INTERVAL_MS = 5_000;
/** Distinct totals held between writes; past it, new kinds wait for room. */
export const MAX_BUFFERED_USAGE_ROWS = 5_000;
/** Writes a total may fail before it is dropped. */
export const MAX_FAILED_USAGE_WRITES = 3;

let buffered = new Map<string, Pending>();
let timer: ReturnType<typeof setTimeout> | null = null;
let flushing: Promise<void> | null = null;
let droppedSinceLastWarning = 0;
let writeRows: (rows: UsageRow[]) => Promise<void> = writeToDatabase;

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
    const row: UsageRow = {
      user_id: args.context.userId,
      org_id: args.context.orgId ?? null,
      day: (args.at ?? new Date()).toISOString().slice(0, 10),
      model: args.model.slice(0, 200),
      provider: providerForModel(args.model),
      key_source: usageKeySource(args.model, args.apiKeys),
      surface: args.context.surface,
      requests: 1,
      input_tokens: tokens.inputTokens,
      output_tokens: tokens.outputTokens,
      cache_read_tokens: tokens.cacheReadTokens,
      cache_write_tokens: tokens.cacheWriteTokens,
    };
    add(row, 0);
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

function add(row: UsageRow, failedWrites: number): void {
  const key = keyOf(row);
  const existing = buffered.get(key);
  if (existing) {
    existing.requests += row.requests;
    existing.input_tokens += row.input_tokens;
    existing.output_tokens += row.output_tokens;
    existing.cache_read_tokens += row.cache_read_tokens;
    existing.cache_write_tokens += row.cache_write_tokens;
    existing.failedWrites = Math.max(existing.failedWrites, failedWrites);
    return;
  }
  if (buffered.size >= MAX_BUFFERED_USAGE_ROWS) {
    droppedSinceLastWarning += 1;
    return;
  }
  buffered.set(key, { ...row, failedWrites });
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
  if (!buffered.size) {
    warnDropped();
    return Promise.resolve();
  }
  const pending = buffered;
  buffered = new Map();
  flushing = (async () => {
    const rows = [...pending.values()];
    try {
      await writeRows(rows.map(({ failedWrites: _failed, ...row }) => row));
    } catch (error) {
      let kept = 0;
      for (const row of rows) {
        if (row.failedWrites + 1 >= MAX_FAILED_USAGE_WRITES) {
          droppedSinceLastWarning += 1;
          continue;
        }
        const { failedWrites, ...rest } = row;
        add(rest, failedWrites + 1);
        kept += 1;
      }
      log.warn(
        tpl`[usage] could not write ${rows.length} usage totals; ${kept} kept for the next write`,
        safeError(error),
      );
      if (kept) schedule();
    } finally {
      warnDropped();
      flushing = null;
    }
  })();
  return flushing;
}

function warnDropped(): void {
  if (!droppedSinceLastWarning) return;
  log.warn(tpl`[usage] dropped ${droppedSinceLastWarning} usage totals`);
  droppedSinceLastWarning = 0;
}

async function writeToDatabase(rows: UsageRow[], db: Db = createServerSupabase()): Promise<void> {
  const { error } = await db.rpc("record_api_key_usage", { p_rows: rows });
  if (error) throw new Error("record_api_key_usage failed", { cause: error });
}

/** Tests only: where totals are written, and an empty buffer. */
export function setUsageWriterForTests(
  writer: ((rows: UsageRow[]) => Promise<void>) | null,
): void {
  writeRows = writer ?? writeToDatabase;
  buffered = new Map();
  droppedSinceLastWarning = 0;
  if (timer) clearTimeout(timer);
  timer = null;
  flushing = null;
}

/** Tests only: the totals waiting to be written. */
export function bufferedUsageForTests(): UsageRow[] {
  return [...buffered.values()].map(({ failedWrites: _failed, ...row }) => row);
}
