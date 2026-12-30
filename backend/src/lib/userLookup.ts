import { chunkArray } from "./arrays";
import { createAdminAuth } from "./auth/admin";
import { confirmedEmail } from "./auth/confirmedEmail";
import type { AdminAuth } from "./auth/types";
import { selectInBatches } from "./batchedQuery";
import type { Db } from "./supabase";
import { safeError } from "./safeError";
import { log } from "./log";
import { requestsActAsUser } from "./requestAccessMode";

/**
 * In DB_ACCESS_MODE=user a request can read only its own user_profiles row.
 * Other people are looked up through lookup_profiles_by_ids and
 * lookup_profiles_by_emails (20261229_15_rls_accounts.sql), which take exact
 * inputs and return an address and photo only for people the caller shares
 * something with. With the secret key the table is read as before.
 */
const viaLookupFunctions = () => requestsActAsUser();

type ProfileLookupRow = {
    user_id: string;
    email: string | null;
    display_name: string | null;
    profile_photo?: string | null;
};

/** `withPhoto: false` where the caller shows none: a photo can be most of a megabyte. */
async function lookupByIds(db: Db, ids: string[], withPhoto = true): Promise<ProfileLookupRow[]> {
    const rows: ProfileLookupRow[] = [];
    for (const batch of chunkArray([...new Set(ids.filter(Boolean))], 50)) {
        const { data, error } = await db.rpc("lookup_profiles_by_ids", { p_user_ids: batch, p_with_photo: withPhoto });
        if (error) throw error;
        rows.push(...((data ?? []) as ProfileLookupRow[]));
    }
    return rows;
}

async function lookupByEmails(db: Db, emails: string[], withPhoto = true): Promise<ProfileLookupRow[]> {
    const rows: ProfileLookupRow[] = [];
    for (const batch of chunkArray([...new Set(emails.filter(Boolean))], 50)) {
        const { data, error } = await db.rpc("lookup_profiles_by_emails", { p_emails: batch, p_with_photo: withPhoto });
        if (error) throw error;
        rows.push(...((data ?? []) as ProfileLookupRow[]));
    }
    return rows;
}

export type ProfileUserInfo = {
    id: string;
    email: string;
    display_name: string | null;
    profile_photo?: string | null;
};

export function normalizeEmail(value: unknown) {
    return typeof value === "string" ? value.trim().toLowerCase() : "";
}

export function normalizeDisplayName(value: unknown) {
    return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function profileAttributionName(
    profile: { display_name?: unknown; email?: unknown } | null | undefined,
    fallback: string,
) {
    return (
        normalizeDisplayName(profile?.display_name) ||
        normalizeEmail(profile?.email) ||
        fallback
    );
}

/**
 * Indexes normalized profile identities by email and user ID.
 * Reads only explicit, caller-authorized roster identities, in bounded batches.
 */
export async function loadProfileUsersByEmail(
    db: Db,
    people: { userIds: string[]; emails: string[] },
) {
    const data: ProfileLookupRow[] = [];
    if (viaLookupFunctions()) {
        data.push(...(await lookupByIds(db, people.userIds)));
        data.push(...(await lookupByEmails(db, people.emails.map(normalizeEmail).filter(Boolean))));
    } else {
        for (const [column, values] of [
            ["user_id", people.userIds],
            ["email", people.emails.map(normalizeEmail).filter(Boolean)],
        ] as const) {
            for (const batch of chunkArray([...new Set(values)], 50)) {
                const result = await db.from("user_profiles")
                    .select("user_id, email, display_name, profile_photo").in(column, batch);
                if (result.error) throw result.error;
                data.push(...(result.data ?? []));
            }
        }
    }

    const userByEmail = new Map<string, ProfileUserInfo>();
    const userById = new Map<string, ProfileUserInfo>();
    for (const row of data ?? []) {
        const email = normalizeEmail(row.email);
        if (!email) continue;
        const info = {
            id: row.user_id as string,
            email,
            display_name: normalizeDisplayName(row.display_name),
            profile_photo: row.profile_photo ?? null,
        };
        userByEmail.set(email, info);
        userById.set(info.id, info);
    }

    return { userByEmail, userById };
}

/**
 * Name and address of exact user ids, for a list the caller is already
 * allowed to see. In user mode an address comes back only for people the
 * caller shares something with (lookup_profiles_by_ids). Throws on failure.
 */
export async function loadProfileIdentitiesByIds(
    db: Db,
    userIds: string[],
): Promise<ProfileLookupRow[]> {
    if (viaLookupFunctions()) return lookupByIds(db, userIds, false);
    return selectInBatches<ProfileLookupRow>("profile identity lookup", userIds, (batch) =>
        db.from("user_profiles").select("user_id, email, display_name").in("user_id", batch),
    );
}

/**
 * Name, address and photo of exact user ids. In user mode the address and
 * photo come back only for people the caller shares something with
 * (lookup_profiles_by_ids); everyone else carries a name alone. Throws on
 * failure.
 */
export async function loadProfilesByIds(
    db: Db,
    userIds: string[],
    /** Names a failed read with the secret key. */
    label = "profile lookup",
): Promise<ProfileLookupRow[]> {
    if (viaLookupFunctions()) return lookupByIds(db, userIds);
    return selectInBatches<ProfileLookupRow>(label, userIds, (batch) =>
        db.from("user_profiles").select("user_id, email, display_name, profile_photo").in("user_id", batch),
    );
}

/**
 * The accounts registered under exact addresses (lower-cased), with name and
 * address. In user mode the photo comes back only for people the caller
 * shares something with (lookup_profiles_by_emails). Throws on failure.
 */
export async function loadProfilesByEmails(
    db: Db,
    emails: string[],
    /** Names a failed read with the secret key. */
    label = "profile lookup by email",
): Promise<ProfileLookupRow[]> {
    const normalized = [...new Set(emails.map(normalizeEmail).filter(Boolean))];
    if (viaLookupFunctions()) return lookupByEmails(db, normalized);
    return selectInBatches<ProfileLookupRow>(label, normalized, (batch) =>
        db.from("user_profiles").select("user_id, email, display_name, profile_photo").in("email", batch),
    );
}

export type CreatorProfile = {
    display_name: string | null;
    /** Only lists that already expose creator emails may pass this on. */
    email: string | null;
    profile_photo: string | null;
};

/**
 * Loads the name and photo of each creator of rows the caller is already
 * authorized to list, keyed by user ID. A failed lookup only warns: a missing
 * avatar must never fail the listing that wanted it.
 */
export async function loadCreatorProfiles(
    db: Db,
    rows: { user_id?: string | null }[],
): Promise<Map<string, CreatorProfile>> {
    const byUserId = new Map<string, CreatorProfile>();
    let data: { user_id: unknown; display_name: unknown; email: unknown; profile_photo?: string | null }[];
    try {
        data = viaLookupFunctions()
            ? await lookupByIds(
                  db,
                  rows.map((row) => row.user_id).filter((id): id is string => !!id),
              )
            : await selectInBatches(
                  "creator profile lookup",
                  rows.map((row) => row.user_id),
                  (batch) =>
                      db
                          .from("user_profiles")
                          .select("user_id, display_name, email, profile_photo")
                          .in("user_id", batch),
              );
    } catch (error) {
        log.warn("userLookup", "failed to load creator profiles", safeError(error));
        return byUserId;
    }
    for (const row of data) {
        byUserId.set(row.user_id as string, {
            display_name: normalizeDisplayName(row.display_name),
            email: normalizeEmail(row.email) || null,
            profile_photo: row.profile_photo ?? null,
        });
    }
    return byUserId;
}

/** Finds public sharing identity fields without exposing an unscoped photo. */
export async function findProfileUserByEmail(db: Db, email: string) {
    const normalized = normalizeEmail(email);
    if (!normalized) return null;

    if (viaLookupFunctions()) {
        const [found] = await lookupByEmails(db, [normalized], false);
        return found
            ? {
                  id: found.user_id,
                  email: normalized,
                  display_name: normalizeDisplayName(found.display_name),
              }
            : null;
    }

    const { data, error } = await db
        .from("user_profiles")
        .select("user_id, email, display_name")
        .eq("email", normalized)
        .maybeSingle();
    if (error) throw error;
    if (!data) return null;

    return {
        id: data.user_id as string,
        email: normalized,
        display_name: normalizeDisplayName(data.display_name),
    };
}

export async function findMissingUserEmails(db: Db, emails: string[]) {
    const normalizedEmails = [...new Set(emails.map(normalizeEmail).filter(Boolean))];
    if (normalizedEmails.length === 0) return [];

    if (viaLookupFunctions()) {
        const found = new Set(
            (await lookupByEmails(db, normalizedEmails, false))
                .map((row) => normalizeEmail(row.email))
                .filter(Boolean),
        );
        return normalizedEmails.filter((email) => !found.has(email));
    }

    const { data, error } = await db
        .from("user_profiles")
        .select("email")
        .in("email", normalizedEmails);
    if (error) throw error;

    const found = new Set(
        (data ?? [])
            .map((row) => normalizeEmail(row.email))
            .filter(Boolean),
    );
    return normalizedEmails.filter((email) => !found.has(email));
}

/**
 * A user's confirmed address, read from the account by the driver that keeps
 * it (lib/auth/admin.ts). For code that acts for a user outside their request
 * (a job): email-keyed grants match only an address the account has proved it
 * owns.
 */
export async function loadConfirmedEmail(
    userId: string,
    auth?: Pick<AdminAuth, "getUserById">,
): Promise<string | null> {
    const { data, error } = await (auth ?? createAdminAuth()).getUserById(userId);
    return error ? null : confirmedEmail(data?.user ?? null);
}

export async function syncProfileEmail(
    db: Db,
    userId: string,
    email: string | null | undefined,
) {
    const normalizedEmail = normalizeEmail(email);
    if (!userId || !normalizedEmail) return null;

    const { data: existing, error: loadError } = await db
        .from("user_profiles")
        .select("email")
        .eq("user_id", userId)
        .maybeSingle();
    if (loadError) return loadError;

    if (!existing) {
        const { error } = await db.from("user_profiles").insert({
            user_id: userId,
            email: normalizedEmail,
        });
        return error;
    }

    if (normalizeEmail(existing.email) === normalizedEmail) return null;

    const { error } = await db
        .from("user_profiles")
        .update({
            email: normalizedEmail,
            updated_at: new Date().toISOString(),
        })
        .eq("user_id", userId);
    return error;
}
