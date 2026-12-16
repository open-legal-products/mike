// user profile load — implementation behind the module facade.
import { type ApiKeyStatus } from "../../lib/providerCredentials/index";
import { getAllUserRouterModels } from "../../lib/routerModels";
import { errorMessage, type Db } from "./user.shared";
import { requestsActAsUser } from "../../lib/requestAccessMode";
import { selectProfile, UserProfileRow } from "./user.profile.storage";

import { serializeProfile } from "./user.profile.serialization";

export async function ensureProfileRow(db: Db, userId: string) {
    const { error } = await db
        .from("user_profiles")
        .upsert(
            { user_id: userId },
            { onConflict: "user_id", ignoreDuplicates: true },
        );
    return error;
}

export async function loadProfile(
    db: Db,
    userId: string,
    options: { repairMissing?: boolean; apiKeyStatus?: ApiKeyStatus } = {},
) {
    let { data, error } = await selectProfile(db, userId, "maybe");

    if (error) return { data: null, error };
    if (!data) {
        if (!options.repairMissing) {
            return { data: null, error: new Error("Profile not found") };
        }

        const ensureError = await ensureProfileRow(db, userId);
        if (ensureError) return { data: null, error: ensureError };

        const created = await selectProfile(db, userId, "single");
        if (created.error) return { data: null, error: created.error };
        data = created.data;
    }

    let row = data as UserProfileRow;
    if (
        row.credits_reset_date &&
        new Date() > new Date(row.credits_reset_date)
    ) {
        const creditsResetDate = new Date();
        creditsResetDate.setDate(creditsResetDate.getDate() + 30);
        // Credits are server-owned columns a signed-in request cannot write;
        // in user mode the function resets them, and only once they are due.
        const { error: resetError } =
            requestsActAsUser()
                ? await db.rpc("reset_own_message_credits", { p_user_id: userId })
                : await db
                      .from("user_profiles")
                      .update({
                          message_credits_used: 0,
                          credits_reset_date: creditsResetDate.toISOString(),
                          updated_at: new Date().toISOString(),
                      })
                      .eq("user_id", userId);

        if (resetError) return { data: null, error: resetError };
        const { data: resetData, error: resetLoadError } = await selectProfile(
            db,
            userId,
            "single",
        );
        if (resetLoadError) return { data: null, error: resetLoadError };
        row = resetData as UserProfileRow;
    }

    try {
        const routerModels = await getAllUserRouterModels(userId, db);
        return {
            data: serializeProfile(routerModels, row, options.apiKeyStatus),
            error: null,
        };
    } catch (routerModelsError) {
        return {
            data: null,
            error:
                routerModelsError instanceof Error
                    ? routerModelsError
                    : new Error(errorMessage(routerModelsError)),
        };
    }
}
