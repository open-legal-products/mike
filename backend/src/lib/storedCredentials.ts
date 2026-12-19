import type { Db } from "./supabase";
import { log } from "./log";
import { safeError } from "./safeError";
import { requestsActAsUser } from "./requestAccessMode";

/**
 * The tables that hold a third-party credential for a person or an
 * organization, each with a `last_used_at` column
 * (20261215_07_stored_credential_last_used.sql). A remote MCP connector's
 * OAuth tokens (user_mcp_oauth_tokens) are tracked on, and deleted with,
 * their connector.
 */
export type StoredCredentialTable =
    | "user_api_keys"
    | "org_api_keys"
    | "user_courtlistener_connections"
    | "user_mcp_connectors"
    | "user_google_drive_tokens"
    | "user_google_workspace_tokens";

/** The accounts domain's credential tables, recorded through record_own_credential_use. */
const OWN_CREDENTIAL_TABLES: ReadonlySet<StoredCredentialTable> = new Set([
    "user_api_keys",
    "user_courtlistener_connections",
]);

/** How often one credential's last_used_at is written, at most. */
export const LAST_USED_WRITE_INTERVAL_MS = 60 * 60 * 1000;
/** How soon a write that failed may be tried again. */
export const LAST_USED_RETRY_INTERVAL_MS = 60 * 1000;

/**
 * Credentials this process wrote last_used_at for within the interval, so a
 * busy credential costs one database round trip an hour, not one per use.
 * The database check in the update is what actually throttles: this only
 * spares it the request. Cleared when it grows past the cap.
 */
const recentlyRecorded = new Map<string, number>();
const RECENTLY_RECORDED_CAP = 10_000;

function failureDetail(error: unknown): Record<string, string> {
    const code = (error as { code?: unknown } | null)?.code;
    return {
        ...safeError(error),
        ...(typeof code === "string" ? { code } : {}),
    };
}

/**
 * Record that a stored credential was just used to call the third party.
 *
 * Fire and forget: it never throws, never waits, and a failed write is only
 * logged, so a request that uses a credential is never slowed or failed by
 * this. Writes at most once an hour per credential; a failed write is tried
 * again by a use at least a minute later.
 */
export function recordStoredCredentialUse(
    db: Db,
    table: StoredCredentialTable,
    id: string | null | undefined,
    now: number = Date.now(),
): void {
    if (!id) return;
    const key = `${table}:${id}`;
    const previous = recentlyRecorded.get(key);
    if (previous !== undefined && now - previous < LAST_USED_WRITE_INTERVAL_MS) return;
    if (recentlyRecorded.size >= RECENTLY_RECORDED_CAP) recentlyRecorded.clear();
    recentlyRecorded.set(key, now);

    // A write that failed recorded nothing: let a use a minute from now try
    // again, instead of leaving a used credential looking idle for an hour.
    // Not at once, so a database that keeps refusing costs one attempt and
    // one warning a minute per credential, not one per request.
    const failed = (error: unknown) => {
        if (recentlyRecorded.get(key) === now)
            recentlyRecorded.set(
                key,
                now - LAST_USED_WRITE_INTERVAL_MS + LAST_USED_RETRY_INTERVAL_MS,
            );
        log.warn("stored-credentials", "last-used write failed", {
            table,
            ...failureDetail(error),
        });
    };

    const stale = new Date(now - LAST_USED_WRITE_INTERVAL_MS).toISOString();
    void Promise.resolve()
        .then(() =>
            // A person's own key and CourtListener token are closed tables
            // for a signed-in request: the function writes the caller's row,
            // at the database's clock, under the same hourly rule.
            requestsActAsUser() && OWN_CREDENTIAL_TABLES.has(table)
                ? db.rpc("record_own_credential_use", { p_table: table, p_id: id })
                : // An organization's key: any member using it may stamp it.
                  requestsActAsUser() && table === "org_api_keys"
                  ? db.rpc("touch_org_api_key", { p_key_id: id, p_stale_before: stale })
                  : db
                      .from(table)
                      .update({ last_used_at: new Date(now).toISOString() })
                      .eq("id", id)
                      .or(`last_used_at.is.null,last_used_at.lt.${stale}`),
        )
        .then(({ error }) => {
            if (error) failed(error);
        })
        .catch(failed);
}

/** Test seam: forget which credentials this process recorded recently. */
export function resetRecordedStoredCredentialUse(): void {
    recentlyRecorded.clear();
}

/**
 * No credential is deleted for being idle until a whole idle period has
 * passed since this date, when last_used_at was first written. Rows that
 * existed before a deployment applied the migration read that moment as
 * their last use (its `default now()`), so this is a second, fixed floor.
 */
export const STORED_CREDENTIAL_TRACKING_SINCE = "2026-12-15T00:00:00.000Z";

/** The idle-period variable. Unset or invalid: nothing is ever deleted. */
export const STORED_CREDENTIAL_MAX_IDLE_DAYS_ENV = "STORED_CREDENTIAL_MAX_IDLE_DAYS";

const MAX_IDLE_DAYS_LIMIT = 36_500;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The configured idle period in whole days, or null when the cleanup is
 * off: unset, blank, not a whole number, below 1 or absurdly large.
 */
export function storedCredentialMaxIdleDays(
    raw: string | undefined = process.env[STORED_CREDENTIAL_MAX_IDLE_DAYS_ENV],
): number | null {
    const value = raw?.trim();
    if (!value || !/^\d+$/.test(value)) return null;
    const days = Number(value);
    if (!Number.isSafeInteger(days) || days < 1 || days > MAX_IDLE_DAYS_LIMIT) return null;
    return days;
}

/**
 * The instant before which a credential's last activity makes it idle, or
 * null when nothing may be deleted: the cleanup is off, or a full period has
 * not yet passed since tracking began.
 */
export function storedCredentialIdleCutoff(
    days: number | null,
    now: number = Date.now(),
): Date | null {
    if (days === null) return null;
    const cutoff = now - days * DAY_MS;
    if (cutoff <= Date.parse(STORED_CREDENTIAL_TRACKING_SINCE)) return null;
    return new Date(cutoff);
}

export type IdleStoredCredentialCounts = Record<StoredCredentialTable, number>;

/**
 * Delete the stored credentials nobody has used for longer than
 * STORED_CREDENTIAL_MAX_IDLE_DAYS. Off (returns null, touches nothing) unless
 * that is set to a whole number of days.
 *
 * A credential is idle when both its last use and its last change are older
 * than the cutoff: a key saved again yesterday, or a Gmail connection made
 * again or reconfigured yesterday, is not idle, whatever its last_used_at
 * says. A null last_used_at means "never recorded" and counts from the row's
 * last change. A token refresh is not a change: the background MCP refresh
 * leaves the connector's updated_at alone (lib/mcp/oauth.ts).
 *
 * Each removal is what the person's own disconnect does, as one conditional
 * statement, so a credential used between the check and the delete is kept:
 *
 *   - provider keys (user_api_keys, org_api_keys): the row is deleted. A
 *     disabled key is the exception: its row is what keeps the provider off
 *     for its owner, the deployment's own key included, and nothing records
 *     a use for it. Its secret is erased and the row stays, so the provider
 *     stays off (lib/providerCredentials/enabled.ts removes the row when the
 *     owner turns the provider back on)
 *   - CourtListener: the token is cleared; the on/off switch stays
 *   - remote MCP connectors that hold a credential (bearer, OAuth, or
 *     encrypted headers): the connector is deleted, and its OAuth tokens,
 *     tool cache and tool audit rows with it (foreign-key cascade)
 *   - Google Drive and Google Workspace: the grant row is deleted. Their
 *     disconnect also cancels pending sign-ins; that is left out so a
 *     reconnect already under way is not cancelled, and those rows expire on
 *     their own. Neither revokes the grant at Google (a revocation would end
 *     the person's other Google grants for the same OAuth client).
 *
 * Logs one line with the count per table; never ids, owners or secrets.
 */
export async function deleteIdleStoredCredentials(
    db: Db,
    options: { now?: number; maxIdleDays?: number | null } = {},
): Promise<IdleStoredCredentialCounts | null> {
    const days =
        options.maxIdleDays !== undefined
            ? options.maxIdleDays
            : storedCredentialMaxIdleDays();
    const cutoff = storedCredentialIdleCutoff(days, options.now);
    if (!cutoff) return null;
    const before = cutoff.toISOString();
    const idleUse = `last_used_at.is.null,last_used_at.lt.${before}`;

    const countOf = async (
        request: PromiseLike<{ data: unknown; error: unknown }>,
    ): Promise<number> => {
        const { data, error } = await request;
        if (error) throw error;
        return Array.isArray(data) ? data.length : 0;
    };

    const deleteKeys = async (table: "user_api_keys" | "org_api_keys") =>
        (await countOf(
            db
                .from(table)
                .delete()
                .eq("enabled", true)
                .lt("updated_at", before)
                .or(idleUse)
                .select("id"),
        )) +
        (await countOf(
            db
                .from(table)
                .update({ encrypted_key: null, iv: null, auth_tag: null })
                .eq("enabled", false)
                .not("encrypted_key", "is", null)
                .lt("updated_at", before)
                .or(idleUse)
                .select("id"),
        ));

    const counts: IdleStoredCredentialCounts = {
        user_api_keys: await deleteKeys("user_api_keys"),
        org_api_keys: await deleteKeys("org_api_keys"),
        user_courtlistener_connections: await countOf(
            db
                .from("user_courtlistener_connections")
                .update({
                    encrypted_key: null,
                    iv: null,
                    auth_tag: null,
                    updated_at: new Date(options.now ?? Date.now()).toISOString(),
                })
                .not("encrypted_key", "is", null)
                .lt("updated_at", before)
                .or(idleUse)
                .select("id"),
        ),
        user_mcp_connectors:
            (await countOf(
                db
                    .from("user_mcp_connectors")
                    .delete()
                    .neq("auth_type", "none")
                    .lt("updated_at", before)
                    .or(idleUse)
                    .select("id"),
            )) +
            (await countOf(
                db
                    .from("user_mcp_connectors")
                    .delete()
                    .eq("auth_type", "none")
                    .not("encrypted_auth_config", "is", null)
                    .lt("updated_at", before)
                    .or(idleUse)
                    .select("id"),
            )),
        user_google_drive_tokens: await countOf(
            db
                .from("user_google_drive_tokens")
                .delete()
                .lt("updated_at", before)
                .or(idleUse)
                .select("id"),
        ),
        user_google_workspace_tokens: await countOf(
            db
                .from("user_google_workspace_tokens")
                .delete()
                .lt("updated_at", before)
                .or(idleUse)
                .select("id"),
        ),
    };

    const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
    if (total > 0) log.info("stored-credentials", "deleted idle credentials", { ...counts, days });
    return counts;
}
