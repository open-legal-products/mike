// Remote A2A agents a person lets the assistant delegate to. Each is read
// from its agent card when added (and on refresh); its credential, when it
// needs one, is encrypted like a connector's. The assistant reaches them as
// tools whose messages wait for approval unless the person always allows the
// agent (lib/a2a/agents.ts).
import { A2A_URL_LABEL, A2aRemoteError, fetchAgentCard, type RemoteAgentCard } from "../../lib/a2a/client";
import {
    A2aOAuthSetupError,
    completeA2aSignIn,
    forgetA2aOAuth,
    isSignedIn,
    resolveA2aOAuthServer,
    saveA2aOAuthServer,
    setA2aOAuthClient,
    signOutOfA2aAgent,
    startA2aSignIn,
    type A2aOAuthRow,
} from "../../lib/a2a/oauth";
import { a2aAuthHeaders, cancelAgentRemoteTasks, remoteTaskDeliveryFor, type A2aAgentRow } from "../../lib/a2a/agents";
import { workspaceFilter } from "../../lib/connectorOwner";
import { log } from "../../lib/log";
import { encryptString } from "../../lib/mcp/client";
import { failure, ok, type ServiceResult } from "../../lib/serviceResult";
import type { Db } from "../../lib/supabase";
import type { RunOwner } from "../runs/runs.service";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** At most this many remote agents per person and workspace. */
export const MAX_A2A_AGENTS_PER_WORKSPACE = 10;

/** What the settings page shows; never the credential. */
export type A2aAgentView = {
    id: string;
    name: string;
    description: string | null;
    card_url: string;
    endpoint_url: string;
    skills: { id: string; name: string; description?: string }[];
    /** How Mike hears back about a task it handed the agent. */
    delivery: "push" | "stream" | "poll";
    has_token: boolean;
    /** How Mike authenticates: nothing, a pasted token, or the person's sign-in. */
    auth: "none" | "bearer" | "oauth";
    /**
     * For a sign-in: where, whether Mike holds a current one, and the client
     * ID the person entered (null: Mike registers itself). Never the secret.
     */
    sign_in: {
        host: string;
        signed_in: boolean;
        signed_in_at: string | null;
        client_id: string | null;
        has_client_secret: boolean;
    } | null;
    enabled: boolean;
    /** Whether a message to the agent is sent at once or waits for approval. */
    permission: "allow" | "ask";
    card_fetched_at: string | null;
    last_used_at: string | null;
    created_at: string;
};

function hostOf(url: string): string {
    try {
        return new URL(url).host;
    } catch {
        return url;
    }
}

function toView(row: A2aAgentRow, oauth: A2aOAuthRow | null = null): A2aAgentView {
    return {
        id: row.id,
        name: row.name,
        description: row.description,
        card_url: row.card_url,
        endpoint_url: row.endpoint_url,
        skills: row.skills ?? [],
        delivery: remoteTaskDeliveryFor(row),
        has_token: row.auth_type === "bearer",
        auth: row.auth_type,
        sign_in:
            row.auth_type === "oauth" && oauth
                ? {
                      host: hostOf(oauth.issuer),
                      signed_in: isSignedIn(oauth),
                      signed_in_at: oauth.signed_in_at,
                      client_id: oauth.client_source === "provided" ? oauth.client_id : null,
                      has_client_secret: oauth.client_source === "provided" && !!oauth.encrypted_client_secret,
                  }
                : null,
        enabled: row.enabled,
        permission: row.permission === "allow" ? "allow" : "ask",
        card_fetched_at: row.card_fetched_at,
        last_used_at: row.last_used_at,
        created_at: row.created_at,
    };
}

/**
 * Words for a card that could not be read. Only text this repository wrote
 * reaches the person: the A2A client's own messages and the URL checks'
 * (which name only the field); anything else is a generic sentence.
 */
function cardFailure(error: unknown) {
    const message =
        error instanceof A2aRemoteError
            ? error.message
            : error instanceof Error && error.message.startsWith(A2A_URL_LABEL)
              ? error.message
              : "The agent card could not be read. Check the URL and that the agent is reachable.";
    return failure("validation", message, "a2a_card_unavailable");
}

function bearerToken(value: unknown): string | null | { error: string } {
    if (value === undefined || value === null || value === "") return null;
    if (typeof value !== "string" || value.length > 4000 || /\s/.test(value.trim()))
        return { error: "The token is not valid." };
    return value.trim();
}

type ClientInput = { clientId: string; clientSecret?: string | null } | null;

/**
 * The OAuth client the person entered for the agent's sign-in server:
 * undefined when the input leaves it alone, null to have Mike register
 * itself. A secret is only for a confidential client; undefined keeps the
 * stored one.
 */
export function oauthClientInput(clientId: unknown, clientSecret: unknown): ClientInput | undefined | { error: string } {
    if (clientId === undefined) {
        return clientSecret === undefined ? undefined : { error: "A client secret needs a client ID." };
    }
    if (clientId === null || clientId === "") {
        return clientSecret === undefined || clientSecret === null || clientSecret === ""
            ? null
            : { error: "A client secret needs a client ID." };
    }
    if (typeof clientId !== "string" || !clientId.trim() || clientId.trim().length > 512 || /\s/.test(clientId.trim()))
        return { error: "The client ID is not valid." };
    if (clientSecret === undefined) return { clientId: clientId.trim() };
    if (clientSecret === null || clientSecret === "") return { clientId: clientId.trim(), clientSecret: null };
    if (typeof clientSecret !== "string" || clientSecret.length > 4000)
        return { error: "The client secret is not valid." };
    return { clientId: clientId.trim(), clientSecret };
}

const NO_SIGN_IN_FOR_CLIENT = "This agent's card does not ask for a sign-in, so it takes no client ID.";

function encryptedAuth(token: string | null) {
    if (!token)
        return { auth_type: "none", encrypted_auth_config: null, auth_config_iv: null, auth_config_tag: null };
    const sealed = encryptString(token);
    return {
        auth_type: "bearer",
        encrypted_auth_config: sealed.encrypted,
        auth_config_iv: sealed.iv,
        auth_config_tag: sealed.tag,
    };
}

async function ownAgents(db: Db, owner: RunOwner): Promise<A2aAgentRow[]> {
    const { data, error } = await db
        .from("user_a2a_agents")
        .select("*")
        .eq("user_id", owner.userId)
        .filter(...workspaceFilter(owner))
        .order("created_at", { ascending: true });
    if (error) throw error;
    return (data ?? []) as A2aAgentRow[];
}

async function oauthRows(db: Db, rows: A2aAgentRow[]): Promise<Map<string, A2aOAuthRow>> {
    const ids = rows.filter((row) => row.auth_type === "oauth").map((row) => row.id);
    if (!ids.length) return new Map();
    const { data, error } = await db
        .from("user_a2a_agent_oauth")
        .select("agent_id, issuer, encrypted_access_token, grant_id, signed_in_at, client_source, client_id, encrypted_client_secret")
        .in("agent_id", ids);
    if (error) throw error;
    return new Map(((data ?? []) as A2aOAuthRow[]).map((row) => [row.agent_id, row]));
}

async function viewOf(db: Db, row: A2aAgentRow): Promise<A2aAgentView> {
    return toView(row, (await oauthRows(db, [row])).get(row.id) ?? null);
}

/**
 * Keep the sign-in server of a card that offers one. Words for a server Mike
 * cannot use come back as a failure.
 */
async function signInServerFailure(db: Db, agentId: string, card: RemoteAgentCard) {
    if (!card.oauth) return null;
    try {
        await saveA2aOAuthServer(db, agentId, await resolveA2aOAuthServer(card.oauth));
        return null;
    } catch (error) {
        if (error instanceof A2aRemoteError) return failure("validation", error.message, "a2a_card_unavailable");
        return { ok: false as const, kind: "error" as const, error };
    }
}

async function ownAgent(db: Db, owner: RunOwner, id: string): Promise<A2aAgentRow | null> {
    if (!UUID_PATTERN.test(id)) return null;
    return (await ownAgents(db, owner)).find((row) => row.id === id) ?? null;
}

export async function listA2aAgents(db: Db, owner: RunOwner): Promise<ServiceResult<A2aAgentView[]>> {
    try {
        const rows = await ownAgents(db, owner);
        const oauth = await oauthRows(db, rows);
        return ok(rows.map((row) => toView(row, oauth.get(row.id) ?? null)));
    } catch (error) {
        return { ok: false, kind: "error", error };
    }
}

/** Add an agent from its card URL, with an optional bearer token. */
export async function createA2aAgent(
    db: Db,
    owner: RunOwner,
    input: { card_url?: unknown; bearer_token?: unknown; oauth_client_id?: unknown; oauth_client_secret?: unknown },
): Promise<ServiceResult<A2aAgentView>> {
    const cardUrl = typeof input.card_url === "string" ? input.card_url.trim() : "";
    if (!cardUrl || cardUrl.length > 2000) return failure("validation", "Agent card URL is required.");
    const token = bearerToken(input.bearer_token);
    if (token && typeof token === "object") return failure("validation", token.error);
    const client = oauthClientInput(input.oauth_client_id, input.oauth_client_secret);
    if (client && "error" in client) return failure("validation", client.error);
    if (client && token) return failure("validation", "Enter a token or a client ID, not both.");
    let existing: A2aAgentRow[];
    try {
        existing = await ownAgents(db, owner);
    } catch (error) {
        return { ok: false, kind: "error", error };
    }
    if (existing.length >= MAX_A2A_AGENTS_PER_WORKSPACE)
        return failure(
            "conflict",
            `A workspace can have at most ${MAX_A2A_AGENTS_PER_WORKSPACE} remote agents.`,
            "a2a_agent_limit_reached",
        );
    let card;
    try {
        card = await fetchAgentCard(cardUrl, token ? { Authorization: `Bearer ${token}` } : {});
    } catch (error) {
        return cardFailure(error);
    }
    if (client && !card.oauth) return failure("validation", NO_SIGN_IN_FOR_CLIENT, "a2a_sign_in_unavailable");
    const { data, error } = await db
        .from("user_a2a_agents")
        .insert({
            user_id: owner.userId,
            org_id: owner.orgId,
            name: card.name,
            description: card.description ?? null,
            card_url: cardUrl,
            endpoint_url: card.endpointUrl,
            skills: card.skills,
            supports_push: card.supportsPush,
            supports_streaming: card.supportsStreaming,
            // A pasted token wins; otherwise the person signs in when the card asks for it.
            ...(token || !card.oauth ? encryptedAuth(token) : { ...encryptedAuth(null), auth_type: "oauth" }),
            card_fetched_at: new Date().toISOString(),
        })
        .select("*")
        .single();
    if (error) return { ok: false, kind: "error", error };
    const row = data as A2aAgentRow;
    if (row.auth_type === "oauth") {
        let failed = await signInServerFailure(db, row.id, card);
        if (!failed && client) {
            try {
                await setA2aOAuthClient(db, row.id, client);
            } catch (error) {
                failed = { ok: false as const, kind: "error" as const, error };
            }
        }
        if (failed) {
            await db.from("user_a2a_agents").delete().eq("id", row.id);
            return failed;
        }
    } else if (card.oauth) {
        // A token was entered for an agent that also takes a sign-in: keep
        // its sign-in server, so removing the token goes back to the
        // sign-in. The token works without it, so a server that cannot be
        // read now does not refuse the agent (a card refresh tries again).
        const failed = await signInServerFailure(db, row.id, card);
        if (failed) log.warn("a2a", "sign-in server not saved for an agent added with a token", { agentId: row.id });
    }
    try {
        return ok(await viewOf(db, row));
    } catch (viewError) {
        return { ok: false, kind: "error", error: viewError };
    }
}

/**
 * Rename, turn on or off, or replace the token of an agent. A new token
 * (or none) changes the connection, so approvals reviewed against the old
 * one no longer send.
 */
export async function updateA2aAgent(
    db: Db,
    owner: RunOwner,
    id: string,
    input: {
        name?: unknown;
        enabled?: unknown;
        permission?: unknown;
        bearer_token?: unknown;
        oauth_client_id?: unknown;
        oauth_client_secret?: unknown;
    },
): Promise<ServiceResult<A2aAgentView>> {
    const update: Record<string, unknown> = {};
    if (input.name !== undefined) {
        if (typeof input.name !== "string" || !input.name.trim() || input.name.trim().length > 100)
            return failure("validation", "Name is not valid.");
        update.name = input.name.trim();
    }
    if (input.enabled !== undefined) {
        if (typeof input.enabled !== "boolean") return failure("validation", "Enabled must be true or false.");
        update.enabled = input.enabled;
    }
    if (input.permission !== undefined) {
        if (input.permission !== "allow" && input.permission !== "ask")
            return failure("validation", "Permission must be allow or ask.");
        update.permission = input.permission;
    }
    let token: string | null | undefined;
    if (input.bearer_token !== undefined) {
        const parsed = bearerToken(input.bearer_token);
        if (parsed && typeof parsed === "object") return failure("validation", parsed.error);
        token = parsed;
    }
    const client = oauthClientInput(input.oauth_client_id, input.oauth_client_secret);
    if (client && "error" in client) return failure("validation", client.error);
    if (client && token) return failure("validation", "Enter a token or a client ID, not both.");
    if (!Object.keys(update).length && token === undefined && client === undefined)
        return failure("validation", "Nothing to change.");
    let current: A2aAgentRow | null;
    let signInOffered = false;
    try {
        current = await ownAgent(db, owner, id);
        if (current) signInOffered = (await oauthRows(db, [{ ...current, auth_type: "oauth" }])).has(current.id);
    } catch (error) {
        return { ok: false, kind: "error", error };
    }
    if (!current) return failure("not_found", "Agent not found");
    if (client && !signInOffered) return failure("validation", NO_SIGN_IN_FOR_CLIENT, "a2a_sign_in_unavailable");
    // A client ID entered means the sign-in, not a token.
    if (client && current.auth_type === "bearer" && token === undefined) token = null;
    // Removing the token of an agent that takes a sign-in goes back to the sign-in.
    if (token !== undefined)
        Object.assign(update, token || !signInOffered ? encryptedAuth(token) : { ...encryptedAuth(null), auth_type: "oauth" });
    const { data, error } = await db
        .from("user_a2a_agents")
        .update({ ...update, updated_at: new Date().toISOString() })
        .eq("id", id)
        .select("*")
        .single();
    if (error) return { ok: false, kind: "error", error };
    try {
        // A different client ends the sign-in it issued.
        if (client !== undefined && signInOffered) await setA2aOAuthClient(db, id, client);
        return ok(await viewOf(db, data as A2aAgentRow));
    } catch (viewError) {
        return { ok: false, kind: "error", error: viewError };
    }
}

/** Read the agent's card again: its name, description, endpoint and skills. */
export async function refreshA2aAgent(db: Db, owner: RunOwner, id: string): Promise<ServiceResult<A2aAgentView>> {
    let current: A2aAgentRow | null;
    try {
        current = await ownAgent(db, owner, id);
    } catch (error) {
        return { ok: false, kind: "error", error };
    }
    if (!current) return failure("not_found", "Agent not found");
    let card;
    try {
        card = await fetchAgentCard(current.card_url, await a2aAuthHeaders(db, current).catch(() => ({})));
    } catch (error) {
        return cardFailure(error);
    }
    const { data, error } = await db
        .from("user_a2a_agents")
        .update({
            description: card.description ?? null,
            endpoint_url: card.endpointUrl,
            skills: card.skills,
            supports_push: card.supportsPush,
            supports_streaming: card.supportsStreaming,
            // A card that now asks for a sign-in gets one, unless a token was pasted.
            ...(card.oauth && current.auth_type === "none" ? { auth_type: "oauth" } : {}),
            // A card that no longer asks for one: the old sign-in is not used.
            ...(!card.oauth && current.auth_type === "oauth" ? { auth_type: "none" } : {}),
            card_fetched_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
        })
        .eq("id", id)
        .select("*")
        .single();
    if (error) return { ok: false, kind: "error", error };
    if (!card.oauth && current.auth_type === "oauth") {
        try {
            await forgetA2aOAuth(db, id);
        } catch (forgetError) {
            return { ok: false, kind: "error", error: forgetError };
        }
    }
    const failed = await signInServerFailure(db, id, card);
    if (failed) return failed;
    try {
        return ok(await viewOf(db, data as A2aAgentRow));
    } catch (viewError) {
        return { ok: false, kind: "error", error: viewError };
    }
}

/**
 * Begin the person's sign-in to an agent: the authorization URL to open.
 * `redirectUri` is Mike's callback, as the authorization server knows it.
 */
export async function startA2aAgentSignIn(
    db: Db,
    owner: RunOwner,
    id: string,
    redirectUri: string,
): Promise<ServiceResult<{ authorizationUrl: string }>> {
    let current: A2aAgentRow | null;
    try {
        current = await ownAgent(db, owner, id);
    } catch (error) {
        return { ok: false, kind: "error", error };
    }
    if (!current) return failure("not_found", "Agent not found");
    if (current.auth_type !== "oauth") return failure("validation", "This agent does not take a sign-in.");
    try {
        return ok(await startA2aSignIn(db, { userId: owner.userId, agentId: id, redirectUri }));
    } catch (error) {
        if (error instanceof A2aOAuthSetupError) return failure("validation", error.message, "a2a_oauth_client_missing");
        if (error instanceof A2aRemoteError) return failure("validation", error.message, "a2a_sign_in_unavailable");
        return { ok: false, kind: "error", error };
    }
}

/**
 * Finish a sign-in with what the authorization server sent back. Only the
 * person who started it can finish it.
 */
export async function completeA2aAgentSignIn(
    db: Db,
    userId: string,
    input: { state: string; code: string; iss?: string },
): Promise<ServiceResult<{ agentId: string }>> {
    try {
        return ok(await completeA2aSignIn(db, { userId, ...input }));
    } catch (error) {
        if (error instanceof A2aRemoteError) return failure("validation", error.message, "a2a_sign_in_unavailable");
        return { ok: false, kind: "error", error };
    }
}

/** Forget the person's sign-in to an agent. Approvals reviewed under it no longer send. */
export async function signOutOfA2aAgentFor(db: Db, owner: RunOwner, id: string): Promise<ServiceResult<A2aAgentView>> {
    try {
        const current = await ownAgent(db, owner, id);
        if (!current) return failure("not_found", "Agent not found");
        if (current.auth_type !== "oauth") return failure("validation", "This agent does not take a sign-in.");
        await signOutOfA2aAgent(db, id);
        return ok(await viewOf(db, current));
    } catch (error) {
        return { ok: false, kind: "error", error };
    }
}

export async function deleteA2aAgent(db: Db, owner: RunOwner, id: string): Promise<ServiceResult<null>> {
    if (!UUID_PATTERN.test(id)) return failure("not_found", "Agent not found");
    // Its open tasks are cancelled at the agent while its credential is
    // still here; the chats waiting for them are told it was removed
    // (modules/a2a/a2a.watcher.ts).
    try {
        const current = await ownAgent(db, owner, id);
        if (current) await cancelAgentRemoteTasks(db, current);
    } catch (error) {
        return { ok: false, kind: "error", error };
    }
    const { data, error } = await db
        .from("user_a2a_agents")
        .delete()
        .eq("id", id)
        .eq("user_id", owner.userId)
        .filter(...workspaceFilter(owner))
        .select("id");
    if (error) return { ok: false, kind: "error", error };
    if (!data?.length) return failure("not_found", "Agent not found");
    return ok(null);
}
