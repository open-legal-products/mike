/**
 * Shared setup for stack tests that act as real signed-in users.
 *
 * These suites run against a local stack (scripts/test-stack.sh, or
 * scripts/test-pg-direct-stack.sh for each driver and sign-in) and prove what
 * row-level security and the request gate allow: each test user gets a real
 * session, and three kinds of client are available:
 *
 *   - `user.db`      the path the backend uses in DB_ACCESS_MODE=user. Through
 *                    Supabase: the publishable key, the user's token and the
 *                    gate header. On the direct driver: the login that holds
 *                    nothing, with the user's own session for the database to
 *                    look up (lib/userDb.ts, createUserDb).
 *   - `user.direct`  the way around the backend. Through Supabase: the same
 *                    token without the gate header, which is what a user could
 *                    send to the data API on their own. On the direct driver:
 *                    the backend's login saying who it acts for with no
 *                    session to show for it. Always refused.
 *   - `stack.admin`  the privileged handle, for seeding and for reading back
 *                    what a user's write really did.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { expect } from "vitest";
import { authDriver } from "../../lib/auth/driver";
import { databaseDriver } from "../../lib/db/driver";
import { openPostgresDb } from "../../lib/db/postgres";
import type { Db } from "../../lib/supabase";
import { createUserDb } from "../../lib/userDb";
import { stackAccounts, stackDb, stackSignIn } from "./stack";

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

/** The driver the application would use here: a suite acts as its users the same way. */
const direct = databaseDriver() === "postgres";
/** Whether the accounts are the backend's own, and not Supabase Auth's. */
const builtin = authDriver() === "builtin";
/** For the few assertions about a Supabase Auth token's own claims. */
export const supabaseAuthTokens = !builtin;
/** For a suite that asks something only PostgREST can be asked: its headers, its other schemas, its HTTP routes. */
export const throughDataApi = !direct;
const userLoginUrl = process.env.MIKE_USER_DATABASE_URL;

/** True when a stack, and what acting as a user on it takes, are configured for this run. */
export const rlsStackAvailable = direct
    ? Boolean(dbUrl && userLoginUrl && process.env.MIKE_DATABASE_URL)
    : Boolean(url && serviceKey && anonKey && gateSecret && dbUrl);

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

/**
 * `text` signed with `key` as an HS256 token's signature is, by the function
 * the database verifies one with (authz.hmac_sha256). Asked of the database
 * so that the tests sign with what they test, and hold no hashing of their
 * own for a session's token to pass through.
 */
export function hs256(text: string, key: string): string {
    const quoted = (value: string) => `'${value.replaceAll("'", "''")}'`;
    return sql(
        `select translate(rtrim(encode(authz.hmac_sha256(convert_to(${quoted(key)}, 'UTF8'), convert_to(${quoted(text)}, 'UTF8')), 'base64'), '='), '+/', '-_')`,
    );
}

export const GATE_HEADER = "x-mike-backend";

const noSession = { persistSession: false, autoRefreshToken: false } as const;

export type RlsUser = {
    id: string;
    email: string;
    password: string;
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

/**
 * The backend's own login on the direct driver, claiming to act for `userId`
 * the only way it could without the user's session: by setting the claims a
 * request through PostgREST would carry. The database believes those from
 * PostgREST, never from this login.
 */
function unproven(userId: string): SupabaseClient {
    const login = new URL(userLoginUrl!);
    const claims = JSON.stringify({ sub: userId, role: "authenticated", aal: "aal2" });
    login.searchParams.set("options", `-c role=authenticated -c request.jwt.claims=${claims}`);
    return openPostgresDb({ connectionString: login.toString(), poolMax: 2, rowSecurity: true }, "unchecked")
        .db as unknown as SupabaseClient;
}

/** The same stack on the direct driver: the application's own handles, and no PostgREST. */
function createDirectRlsStack(): RlsStack {
    const admin = stackDb() as StackClient;
    const accounts = stackAccounts();
    const created: string[] = [];
    const password = `Rls-${randomUUID()}`;
    return {
        admin,
        async createUser(label, options = {}) {
            const email = `rls-${label}-${randomUUID().slice(0, 8)}@test.local`;
            const result = await accounts.createUser({ email, password, email_confirm: true });
            if (result.error || !result.data.user) {
                throw result.error ?? new Error(`could not create ${label}`);
            }
            const id = result.data.user.id;
            created.push(id);
            const token = await stackSignIn(email, password);
            if (options.confirmed === false) {
                sql(
                    builtin
                        ? `update auth.users set email_verified = false where id = '${id}'`
                        : `update auth.users set email_confirmed_at = null where id = '${id}'`,
                );
            }
            return { id, email, password, token, db: userDbFor(token), direct: unproven(id) };
        },
        async cleanup() {
            // A refused deletion is an answer, as it is from Supabase Auth: an
            // organization's last owner stays, and the suite's own cleanup has
            // already removed what it made.
            for (const id of created.splice(0)) await accounts.deleteUser(id).catch(() => undefined);
        },
    };
}

export function createRlsStack(): RlsStack {
    if (!rlsStackAvailable) {
        throw new Error(
            direct
                ? "RLS stack tests on the direct driver need SUPABASE_TEST_DB_URL, MIKE_DATABASE_URL and MIKE_USER_DATABASE_URL"
                : "RLS stack tests need SUPABASE_TEST_URL, SUPABASE_TEST_SERVICE_ROLE_KEY, SUPABASE_TEST_ANON_KEY, SUPABASE_TEST_GATE_SECRET and SUPABASE_TEST_DB_URL",
        );
    }
    if (direct) return createDirectRlsStack();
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
                password,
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

/** A handle that acts the way the backend does in DB_ACCESS_MODE=user, for `token`. */
export function userDbFor(token: string): StackClient {
    if (direct) return createUserDb(token) as StackClient;
    return createClient(url!, anonKey!, {
        accessToken: async () => token,
        global: { headers: { [GATE_HEADER]: gateSecret! } },
        auth: noSession,
    }) as unknown as StackClient;
}

/*
 * What Supabase Auth and the backend's own sign-in keep differently: second
 * factors and sessions. A suite says what it means, and this writes it where
 * the stack's sign-in looks.
 */

/** Confirm an account's address, as following the emailed link does on either sign-in. */
export function confirmAddress(userId: string): void {
    sql(`do $$ begin
        if to_regclass('auth.builtin_auth') is not null then
            update auth.users set email_verified = true where id = '${userId}';
        else
            update auth.users set email_confirmed_at = now() where id = '${userId}';
        end if;
    end $$`);
}

/** Give the account a verified authenticator. */
export function addVerifiedFactor(user: RlsUser): void {
    sql(
        builtin
            ? `insert into auth.two_factors (user_id, secret, backup_codes, verified) values ('${user.id}', 'x', 'x', true) on conflict (user_id) do update set verified = true`
            : `insert into auth.mfa_factors (id, user_id, friendly_name, factor_type, status, created_at, updated_at, secret)
               values ('${randomUUID()}', '${user.id}', 'rls-${randomUUID().slice(0, 8)}', 'totp', 'verified', now(), now(), 'JBSWY3DPEHPK3PXP')`,
    );
}

export function removeFactors(...users: RlsUser[]): void {
    if (users.length === 0) return;
    const ids = users.map((user) => `'${user.id}'`).join(", ");
    sql(`delete from auth.${builtin ? "two_factors" : "mfa_factors"} where user_id in (${ids})`);
}

/** A Supabase Auth token's claims. */
const claimsOf = (token: string) =>
    JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()) as Record<string, unknown>;

/**
 * A token for the account's session that says it has used its second factor,
 * or null where this run cannot make one: Supabase Auth's is re-signed with
 * the stack's secret, and the built-in sign-in's is a second session, marked
 * in its table as an authenticator's code marks it.
 */
export async function secondFactorToken(user: RlsUser): Promise<string | null> {
    if (builtin) {
        const token = await stackSignIn(user.email, user.password);
        sql(`update auth.sessions set aal = 'aal2' where token = authz.sealed_session('${token}')`);
        return token;
    }
    const secret = process.env.SUPABASE_TEST_JWT_SECRET;
    if (!secret) return null;
    // Signed with the stack's secret, which GoTrue's verifiers accept beside
    // whatever key it signs with itself. The claims are the session's own, so
    // the gate still finds the session behind them.
    const claims = claimsOf(user.token);
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const body = `${encode({ alg: "HS256", typ: "JWT" })}.${encode({
        ...claims,
        aal: "aal2",
        amr: [...((claims.amr as unknown[] | undefined) ?? []), { method: "totp", timestamp: claims.iat }],
    })}`;
    return `${body}.${hs256(body, secret)}`;
}

/** Which row of the sign-in's sessions `user.token` belongs to. */
const sessionWhere = (user: RlsUser): string =>
    builtin ? `token = authz.sealed_session('${user.token}')` : `id = '${String(claimsOf(user.token).session_id)}'`;

/** What signing out does: the session is gone, though the token has time left. */
export function endSession(user: RlsUser): void {
    sql(`delete from auth.sessions where ${sessionWhere(user)}`);
}

/** Put the session past its end. */
export function expireSession(user: RlsUser): void {
    sql(`update auth.sessions set ${builtin ? "expires_at" : "not_after"} = now() - interval '1 minute' where ${sessionWhere(user)}`);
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

/**
 * What going around the backend gets (`user.direct`). The data API refuses
 * such a request outright, whatever it asks. On the direct driver the
 * backend's login can ask; the database refuses it wherever the answer
 * depends on who is asking, and what is left has no row in it for anybody.
 */
export async function expectRefused(
    query: PromiseLike<{ data: unknown; error: { code?: string } | null }>,
): Promise<void> {
    const { data, error } = await query;
    if (throughDataApi || error) {
        expect(error?.code).toBe("42501");
        return;
    }
    expect(Array.isArray(data) ? data : data == null ? [] : [data]).toEqual([]);
}
