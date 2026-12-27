import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Gated: runs only against a real (local) Supabase stack.
//   supabase start, then export:
//     SUPABASE_TEST_URL, SUPABASE_TEST_SERVICE_ROLE_KEY
// or use scripts/test-stack.sh which reads them from `supabase status`.
//
// Pins record_api_key_usage adding a batch of usage totals once. The backend
// sends a batch again when its write looks failed (usageRecorder.ts); one
// whose first write had committed must not be counted twice, and one whose
// first write failed before commit must still be counted.
const url = process.env.SUPABASE_TEST_URL;
const serviceKey = process.env.SUPABASE_TEST_SERVICE_ROLE_KEY;
const maybeDescribe = url && serviceKey ? describe : describe.skip;

maybeDescribe("record_api_key_usage — a batch is added once", () => {
    let admin: SupabaseClient;
    let userId = "";

    const row = (over: Record<string, unknown> = {}) => ({
        user_id: userId,
        org_id: null,
        day: "2026-12-09",
        model: "claude-sonnet-5-5",
        provider: "claude",
        key_source: "user",
        surface: "chat",
        requests: 2,
        input_tokens: 100,
        output_tokens: 20,
        cache_read_tokens: 5,
        cache_write_tokens: 1,
        ...over,
    });

    const record = (batchId: string | null, rows: unknown) =>
        admin.rpc("record_api_key_usage", { p_batch_id: batchId, p_rows: rows });

    /** The person's totals for one feature, as the Usage page reads them. */
    const totals = async (surface: string) => {
        const { data, error } = await admin
            .from("api_key_usage_daily")
            .select("requests, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens")
            .eq("user_id", userId)
            .eq("surface", surface);
        if (error) throw error;
        return data;
    };

    beforeAll(async () => {
        admin = createClient(url!, serviceKey!, {
            auth: { persistSession: false, autoRefreshToken: false },
        });
        const suffix = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
        const created = await admin.auth.admin.createUser({
            email: `usage-batches-${suffix}@test.local`,
            password: "StackTest1!",
            email_confirm: true,
        });
        if (created.error || !created.data.user) {
            throw created.error ?? new Error("Could not create the user");
        }
        userId = created.data.user.id;
    });

    afterAll(async () => {
        // The person's usage rows go with their account.
        if (userId) await admin.auth.admin.deleteUser(userId);
    });

    it("adds a batch sent twice once, and a later batch on top", async () => {
        const batch = crypto.randomUUID();

        expect((await record(batch, [row()])).error).toBeNull();
        // The same batch again, as after an answer lost on the way back.
        expect((await record(batch, [row()])).error).toBeNull();
        expect(await totals("chat")).toEqual([
            { requests: 2, input_tokens: 100, output_tokens: 20, cache_read_tokens: 5, cache_write_tokens: 1 },
        ]);

        expect((await record(crypto.randomUUID(), [row({ requests: 1 })])).error).toBeNull();
        expect(await totals("chat")).toEqual([
            { requests: 3, input_tokens: 200, output_tokens: 40, cache_read_tokens: 10, cache_write_tokens: 2 },
        ]);
    });

    it("adds a batch whose first write failed before commit when it is sent again", async () => {
        const batch = crypto.randomUUID();

        // Fails inside the function, after the id is taken: all of it rolls back.
        const failed = await record(batch, [row({ surface: "tabular", key_source: "nobody's" })]);
        expect(failed.error).not.toBeNull();
        expect(await totals("tabular")).toEqual([]);

        expect((await record(batch, [row({ surface: "tabular" })])).error).toBeNull();
        expect(await totals("tabular")).toEqual([
            { requests: 2, input_tokens: 100, output_tokens: 20, cache_read_tokens: 5, cache_write_tokens: 1 },
        ]);
    });

    it("refuses a batch without an id, and the call that took none", async () => {
        expect((await record(null, [row({ surface: "chat_title" })])).error).not.toBeNull();
        const old = await admin.rpc("record_api_key_usage", { p_rows: [row({ surface: "chat_title" })] });
        expect(old.error).not.toBeNull();
        expect(await totals("chat_title")).toEqual([]);
    });
});
