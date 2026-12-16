// Business logic for the usage module: model usage on API keys over a range
// of days, for Settings > Usage and an organization's Usage page.
//
// Usage is recorded by lib/llm/usageRecorder as daily totals per person,
// workspace, model, provider, key source and feature. Who sees what:
//
//   Personal                    the caller's own usage there
//   an organization, as owner   everyone's usage in it, by member too
//   or admin
//   an organization, as member  only their own usage in it
//
// Costs are estimates at the providers' list prices (lib/llm/modelPrices):
// the key's provider bills the usage, not Mike.

import type {
  ApiKeyUsage,
  ApiKeyUsageMemberRow,
  ApiKeyUsageRow,
} from "@mike/contracts";
import type { Db } from "../../lib/supabase";
import { getOrgRoleOrThrow, isOrgAdmin } from "../../lib/access";
import { isPersonalOrg } from "../../lib/personalOrgs";
import { selectAllByKey, selectInBatches } from "../../lib/batchedQuery";
import { requestsActAsUser } from "../../lib/requestAccessMode";
import { loadProfileIdentitiesByIds } from "../../lib/userLookup";
import { listPriceCostMicros } from "../../lib/llm/modelPrices";
import {
  failure,
  internalFailure,
  ok,
  type ServiceResult,
} from "../../lib/serviceResult";

const DAY_MS = 24 * 60 * 60 * 1000;
/** The longest range one read covers. */
export const MAX_USAGE_RANGE_DAYS = 366;

export type UsageRange = { from: Date; to: Date };

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2}))?$/;

/** Labels for the providers a row names, as Settings names them. */
export const PROVIDER_LABELS: Record<string, string> = {
  claude: "Anthropic",
  gemini: "Google Gemini",
  openai: "OpenAI",
  mistral: "Mistral AI",
  xai: "xAI",
  bedrock: "Amazon Bedrock",
  azure: "Azure OpenAI",
  "azure-foundry": "Azure AI Foundry",
  vertex: "Google Vertex AI",
  openrouter: "OpenRouter",
  vercel: "Vercel AI Gateway",
  "opencode-go": "OpenCode Go",
  custom: "OpenAI-compatible endpoint",
  "openai-compatible": "Configured endpoint",
  ollama: "Ollama",
};

/** Labels for the features a row names. */
export const FEATURE_LABELS: Record<string, string> = {
  chat: "Assistant",
  project_chat: "Project chats",
  word_chat: "Word add-in",
  tabular_chat: "Tabular review chats",
  subagent: "Subagents",
  tabular_extract: "Tabular review",
  tabular_prompt: "Column prompts",
  playbook_review: "Playbook reviews",
  playbook_import: "Playbook imports",
  memory: "Memory",
  chat_title: "Chat titles",
};

export const KEY_SOURCE_LABELS: Record<string, string> = {
  user: "Personal key",
  org: "Organization key",
  env: "Deployment key",
};

/** A UTC midnight. */
function utcDayStart(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

/** One end of a range: YYYY-MM-DD, or an ISO 8601 timestamp with its offset. */
export function parseUsageDate(value: unknown): Date | null {
  if (typeof value !== "string") return null;
  const match = DATE_PATTERN.exec(value);
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (
    calendar.getUTCFullYear() !== year ||
    calendar.getUTCMonth() !== month - 1 ||
    calendar.getUTCDate() !== day
  )
    return null;
  const date = new Date(value.length === 10 ? `${value}T00:00:00.000Z` : value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * The range a request asks for, widened to whole UTC days. Neither end given
 * is the current calendar month (UTC), days still to come included. Null when
 * the range is malformed, reversed or longer than MAX_USAGE_RANGE_DAYS.
 */
export function resolveUsageRange(
  query: { from?: unknown; to?: unknown },
  now: Date = new Date(),
): UsageRange | null {
  const given = (value: unknown) => value !== undefined && value !== null && value !== "";
  if (!given(query.from) && !given(query.to)) {
    const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
    return { from, to };
  }
  const to = given(query.to) ? parseUsageDate(query.to) : now;
  if (!to) return null;
  const from = given(query.from)
    ? parseUsageDate(query.from)
    : new Date(to.getTime() - 30 * DAY_MS);
  if (!from || from >= to) return null;
  const start = utcDayStart(from);
  // The end is exclusive: the day holding its last instant is the last day.
  const end = new Date(utcDayStart(new Date(to.getTime() - 1)).getTime() + DAY_MS);
  if (end.getTime() - start.getTime() > MAX_USAGE_RANGE_DAYS * DAY_MS) return null;
  return { from: start, to: end };
}

type StoredRow = {
  id: number;
  user_id: string;
  day: string;
  model: string;
  provider: string;
  key_source: string;
  surface: string;
  requests: number | string;
  input_tokens: number | string;
  output_tokens: number | string;
  cache_read_tokens: number | string;
  cache_write_tokens: number | string;
};

type Totals = {
  requests: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost_micros: number | null;
  /** Some of it is on a model with no known price. */
  unpriced: boolean;
};

const emptyTotals = (): Totals => ({
  requests: 0,
  input_tokens: 0,
  output_tokens: 0,
  cache_read_tokens: 0,
  cache_write_tokens: 0,
  cost_micros: null,
  unpriced: false,
});

/**
 * Totals as a row reports them: an amount that covers only the priced part
 * of its usage is marked partial, so the page does not pass it off as the
 * whole.
 */
const reported = ({ unpriced, ...totals }: Totals) => ({
  ...totals,
  cost_partial: unpriced && totals.cost_micros !== null,
});

function addInto(into: Totals, row: StoredRow): void {
  const tokens = {
    inputTokens: Number(row.input_tokens) || 0,
    outputTokens: Number(row.output_tokens) || 0,
    cacheReadTokens: Number(row.cache_read_tokens) || 0,
    cacheWriteTokens: Number(row.cache_write_tokens) || 0,
  };
  into.requests += Number(row.requests) || 0;
  into.input_tokens += tokens.inputTokens;
  into.output_tokens += tokens.outputTokens;
  into.cache_read_tokens += tokens.cacheReadTokens;
  into.cache_write_tokens += tokens.cacheWriteTokens;
  const cost = listPriceCostMicros(row.model, tokens);
  if (cost === null) into.unpriced = true;
  else into.cost_micros = (into.cost_micros ?? 0) + cost;
}

const totalTokens = (
  row: Pick<Totals, "input_tokens" | "output_tokens" | "cache_read_tokens" | "cache_write_tokens">,
) =>
  row.input_tokens + row.output_tokens + row.cache_read_tokens + row.cache_write_tokens;

function grouped(
  rows: StoredRow[],
  keyOf: (row: StoredRow) => string,
  labelOf: (key: string) => string,
  order: "key" | "size",
): ApiKeyUsageRow[] {
  const groups = new Map<string, Totals>();
  for (const row of rows) {
    const key = keyOf(row);
    let totals = groups.get(key);
    if (!totals) groups.set(key, (totals = emptyTotals()));
    addInto(totals, row);
  }
  const out = [...groups].map(([key, totals]) => ({ key, label: labelOf(key), ...reported(totals) }));
  return order === "key"
    ? out.sort((a, b) => a.key.localeCompare(b.key))
    : out.sort(
        (a, b) =>
          totalTokens(b) - totalTokens(a) ||
          (b.cost_micros ?? 0) - (a.cost_micros ?? 0) ||
          a.key.localeCompare(b.key),
      );
}

/** Who the caller may see usage of in `orgId`, or why they may not. */
async function viewerScope(
  db: Db,
  userId: string,
  orgId: string | null,
): Promise<ServiceResult<{ orgId: string | null; ownOnly: boolean }>> {
  if (!orgId) return ok({ orgId: null, ownOnly: true });
  if (!UUID_PATTERN.test(orgId)) return failure("validation", "Invalid organization.");
  // Someone outside the organization is told nothing about it.
  const role = await getOrgRoleOrThrow(userId, orgId, db);
  if (!role) return failure("not_found", "Organization not found.");
  // A personal organization's usage is filed under Personal.
  if (await isPersonalOrg(db, orgId)) return ok({ orgId: null, ownOnly: true });
  return ok({ orgId, ownOnly: !isOrgAdmin(role) });
}

async function memberIdentities(
  db: Db,
  userIds: string[],
): Promise<Map<string, { name: string | null; email: string | null }>> {
  // Other members' profiles are not readable as a signed-in user: user mode
  // goes through the exact-id lookup function.
  const profiles = requestsActAsUser()
    ? await loadProfileIdentitiesByIds(db, userIds)
    : await selectInBatches<{
        user_id: string;
        email: string | null;
        display_name: string | null;
      }>("usage member profiles", userIds, (batch) =>
        db.from("user_profiles").select("user_id, email, display_name").in("user_id", batch),
      );
  return new Map(
    profiles.map((profile) => [
      profile.user_id,
      { name: profile.display_name?.trim() || null, email: profile.email ?? null },
    ]),
  );
}

/** GET /usage: the caller's view of API key usage over a range of days. */
export async function getApiKeyUsage(
  db: Db,
  args: { userId: string; query: Record<string, unknown> },
): Promise<ServiceResult<ApiKeyUsage>> {
  const rawOrgId = args.query.org_id;
  if (rawOrgId !== undefined && typeof rawOrgId !== "string")
    return failure("validation", "Invalid organization.");
  const range = resolveUsageRange(args.query);
  if (!range)
    return failure(
      "validation",
      `Choose a range of at most ${MAX_USAGE_RANGE_DAYS} days, with its start before its end.`,
    );
  try {
    const scope = await viewerScope(db, args.userId, rawOrgId || null);
    if (!scope.ok) return scope;
    const { orgId, ownOnly } = scope.data;
    const firstDay = range.from.toISOString().slice(0, 10);
    const lastDay = new Date(range.to.getTime() - 1).toISOString().slice(0, 10);
    const rows = await selectAllByKey<StoredRow>("usage rows", () => {
      let query = db
        .from("api_key_usage_daily")
        .select(
          "id, user_id, day, model, provider, key_source, surface, requests, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens",
        )
        .gte("day", firstDay)
        .lte("day", lastDay);
      query = orgId ? query.eq("org_id", orgId) : query.is("org_id", null);
      if (ownOnly) query = query.eq("user_id", args.userId);
      return query;
    });

    const total = emptyTotals();
    for (const row of rows) addInto(total, row);
    const showMembers = !!orgId && !ownOnly;
    const identities = showMembers
      ? await memberIdentities(db, [...new Set(rows.map((row) => row.user_id))])
      : new Map<string, { name: string | null; email: string | null }>();
    const byMember: ApiKeyUsageMemberRow[] = showMembers
      ? grouped(
          rows,
          (row) => row.user_id,
          (key) => identities.get(key)?.name ?? identities.get(key)?.email ?? "Former member",
          "size",
        ).map((row) => ({
          ...row,
          user_id: row.key,
          email: identities.get(row.key)?.email ?? null,
        }))
      : [];

    return ok({
      org_id: orgId,
      own_only: !!orgId && ownOnly,
      from: range.from.toISOString(),
      to: range.to.toISOString(),
      totals: { key: "total", label: "Total", ...reported(total) },
      by_day: grouped(rows, (row) => row.day, (key) => key, "key"),
      by_model: grouped(rows, (row) => row.model, (key) => key, "size"),
      by_provider: grouped(
        rows,
        (row) => row.provider,
        (key) => PROVIDER_LABELS[key] ?? key,
        "size",
      ),
      by_key_source: grouped(
        rows,
        (row) => row.key_source,
        (key) => KEY_SOURCE_LABELS[key] ?? key,
        "size",
      ),
      by_feature: grouped(
        rows,
        (row) => row.surface,
        (key) => FEATURE_LABELS[key] ?? key,
        "size",
      ),
      by_member: byMember,
    });
  } catch (error) {
    return internalFailure(error);
  }
}
