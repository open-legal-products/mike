/**
 * Shared setup for stack tests that act as real signed-in users.
 *
 * These suites run against a local Supabase stack (see scripts/test-stack.sh)
 * and prove what row-level security and the request gate allow: each test
 * user gets a real GoTrue session, and three kinds of client are available:
 *
 *   - `user.db`      the path the backend uses in DB_ACCESS_MODE=user: the
 *                    publishable key, the user's token and the gate header.
 *   - `user.direct`  the same token without the gate header: what a user
 *                    could send to the data API on their own. Always refused.
 *   - `stack.admin`  the secret key, for seeding and for reading back what a
 *                    user's write really did.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { Db } from "../../lib/supabase";

/**
 * A supabase-js client whose tables and functions are typed as the
 * application's data handle, so a suite can hand it to the application's own
 * functions. The client has that shape, but the checker cannot compare the two
 * builders (lib/db/supabase.ts), so the helper says so once.
 */
export type StackClient = Omit<SupabaseClient, "from" | "rpc"> & Db;

/** `client` as the application's data handle. */
export const asDb = (client: unknown): Db => client as Db;

const url = process.env.SUPABASE_TEST_URL;
const serviceKey = process.env.SUPABASE_TEST_SERVICE_ROLE_KEY;
const anonKey = process.env.SUPABASE_TEST_ANON_KEY;
const gateSecret = process.env.SUPABASE_TEST_GATE_SECRET;
const dbUrl = process.env.SUPABASE_TEST_DB_URL;

/** True when a stack and its gate secret are configured for this run. */
export const rlsStackAvailable = Boolean(
    url && serviceKey && anonKey && gateSecret && dbUrl,
);

/**
 * Run SQL over a direct database connection (psql must be on PATH) and
 * return its unaligned output. For state the API cannot produce, such as an
 * account whose address is not confirmed, and for reading catalogs.
 */
export function sql(statement: string): string {
    if (!dbUrl) throw new Error("SUPABASE_TEST_DB_URL is not set");
    return execFileSync(
        "psql",
        [dbUrl, "-XAtq", "--set", "ON_ERROR_STOP=1", "-c", statement],
        { encoding: "utf8" },
    ).trim();
}

export const GATE_HEADER = "x-mike-backend";

const noSession = { persistSession: false, autoRefreshToken: false } as const;

export type RlsUser = {
    id: string;
    email: string;
    token: string;
    /** Acts as this user the way the backend does. */
    db: StackClient;
    /** This user's token sent straight to the data API, without the gate. */
    direct: SupabaseClient;
};

export type RlsStack = {
    admin: StackClient;
    /** Create a user with a session. `confirmed: false` clears the address's
     *  confirmation after sign-in: GoTrue issues no session to an unconfirmed
     *  account, but one can exist (a session that predates an address change). */
    createUser(label: string, options?: { confirmed?: boolean }): Promise<RlsUser>;
    /** Delete every user this stack created (cascades to what they own). */
    cleanup(): Promise<void>;
};

export function createRlsStack(): RlsStack {
    if (!rlsStackAvailable) {
        throw new Error(
            "RLS stack tests need SUPABASE_TEST_URL, SUPABASE_TEST_SERVICE_ROLE_KEY, SUPABASE_TEST_ANON_KEY, SUPABASE_TEST_GATE_SECRET and SUPABASE_TEST_DB_URL",
        );
    }
    const admin = createClient(url!, serviceKey!, { auth: noSession }) as unknown as StackClient;
    const created: string[] = [];
    const password = `Rls-${randomUUID()}`;

    const clientFor = (token: string, withGate: boolean) =>
        createClient(url!, anonKey!, {
            accessToken: async () => token,
            global: withGate ? { headers: { [GATE_HEADER]: gateSecret! } } : {},
        });

    return {
        admin,
        async createUser(label, options = {}) {
            const email = `rls-${label}-${randomUUID().slice(0, 8)}@test.local`;
            const result = await admin.auth.admin.createUser({
                email,
                password,
                email_confirm: true,
            });
            if (result.error || !result.data.user) {
                throw result.error ?? new Error(`could not create ${label}`);
            }
            const id = result.data.user.id;
            created.push(id);
            const signIn = await createClient(url!, anonKey!, {
                auth: noSession,
            }).auth.signInWithPassword({ email, password });
            if (signIn.error || !signIn.data.session) {
                throw signIn.error ?? new Error(`no session for ${label}`);
            }
            const token = signIn.data.session.access_token;
            if (options.confirmed === false) {
                sql(`update auth.users set email_confirmed_at = null where id = '${id}'`);
            }
            return {
                id,
                email,
                token,
                db: clientFor(token, true) as unknown as StackClient,
                direct: clientFor(token, false),
            };
        },
        async cleanup() {
            for (const id of created.splice(0)) {
                await admin.auth.admin.deleteUser(id);
            }
        },
    };
}

/** The outcome of a PostgREST call, reduced to what RLS tests assert on. */
export type Outcome = { rows: number; errorCode: string | null };

export async function outcome(
    query: PromiseLike<{ data: unknown; error: { code?: string } | null }>,
): Promise<Outcome> {
    const { data, error } = await query;
    const rows = Array.isArray(data) ? data.length : data ? 1 : 0;
    return { rows, errorCode: error?.code ?? null };
}
