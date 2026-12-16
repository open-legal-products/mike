import type { Db } from "../supabase";
import { failure, internalFailure, ok, type ServiceResult } from "../serviceResult";
import { getApiKeyStatusFor, type ApiKeyOwner, type ApiKeyProvider, type ApiKeyStatus, } from "./store";
import { requestsActAsUser } from "../requestAccessMode";
const OWNER_TABLE = {
    user: { table: "user_api_keys", column: "user_id" },
    org: { table: "org_api_keys", column: "org_id" },
} as const;
/** The same toggle, for a person's key or an organization's. */
export async function setApiKeyEnabledFor(
    db: Db,
    owner: ApiKeyOwner,
    provider: ApiKeyProvider,
    enabled: boolean,
): Promise<ServiceResult<ApiKeyStatus>> {
    const { table, column } = OWNER_TABLE[owner.kind];
    try {
        if (requestsActAsUser()) {
            // The same steps, in one function: over the caller's own row, or
            // over an organization's row for its owners and admins.
            const { data, error } = owner.kind === "user"
                ? await db.rpc("set_user_api_key_enabled", {
                      p_user_id: owner.id,
                      p_provider: provider,
                      p_enabled: enabled,
                  })
                : await db.rpc("set_org_api_key_enabled", {
                      p_org_id: owner.id,
                      p_provider: provider,
                      p_enabled: enabled,
                  });
            if (error) return internalFailure(error);
            if (data === "not_found")
                return failure(
                    "not_found",
                    owner.kind === "org"
                        ? "Save an organization key before changing this provider's status."
                        : "Save a personal key before changing this provider's status.",
                );
            return ok(await getApiKeyStatusFor(owner, db));
        }
        let update = db
            .from(table)
            .update({ enabled, updated_at: new Date().toISOString() })
            .eq(column, owner.id)
            .eq("provider", provider);
        // Only a row that still has its key can be turned on (see below).
        if (enabled) update = update.not("encrypted_key", "is", null);
        const { data, error } = await update.select("provider");
        if (error) return internalFailure(error);
        if (!data?.length) {
            // The idle cleanup erased this disabled key's secret and kept the
            // row as the provider's "off" switch (lib/storedCredentials.ts).
            // Turning the provider back on removes it: there is no saved key
            // to enable, and whatever lies beneath applies again.
            const erased = enabled
                ? await db
                      .from(table)
                      .delete()
                      .eq(column, owner.id)
                      .eq("provider", provider)
                      .is("encrypted_key", null)
                      .select("provider")
                : null;
            if (erased?.error) return internalFailure(erased.error);
            if (!erased?.data?.length)
                return failure(
                    "not_found",
                    owner.kind === "org"
                        ? "Save an organization key before changing this provider's status."
                        : "Save a personal key before changing this provider's status.",
                );
        }
        return ok(await getApiKeyStatusFor(owner, db));
    } catch (error) {
        return internalFailure(error);
    }
}
