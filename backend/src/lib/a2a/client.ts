// Mike as an A2A client (protocol 1.0, JSON-RPC binding): reading a remote
// agent's card, handing it a task, and hearing back about the task. Every
// request goes through the connectors' SSRF guard (guardedFetch), so a remote
// agent can never be pointed at a private address, and every response is
// read with a size cap and a deadline.
//
// Nothing here decides whether a message may be sent: the assistant reaches
// a remote agent only through an approval the user gave for that exact
// message (lib/a2a/agents.ts). Nothing here waits for a task to finish
// either: a send returns at once, and the remote task watcher hears about
// the task later (modules/a2a/a2a.watcher.ts).
import { randomUUID } from "node:crypto";
import { AppError } from "../appError";
import { guardedFetch, validateRemoteMcpUrl } from "../mcp/client";
import {
    A2A_JSONRPC_BINDING,
    A2A_METHODS,
    A2A_PROTOCOL_VERSION,
    A2A_SETTLED_STATES,
    A2A_VERSION_HEADER,
    fromWireState,
    isSupportedA2aVersion,
    textOfParts,
    type A2aAgentCard,
    type A2aAgentSkill,
    type A2aMessage,
    type A2aPushNotificationConfig,
    type A2aTask,
    type A2aTaskState,
    type JsonRpcResponse,
} from "./protocol";

export const A2A_URL_LABEL = "A2A agent URL";

/** How long one request to a remote agent may take. */
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_CARD_BYTES = 256 * 1024;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_SKILLS = 50;
const MAX_ID_CHARS = 256;

/** A remote agent answered with an error, or with something that is not A2A. */
export class A2aRemoteError extends AppError {
    /** The JSON-RPC error code (or HTTP 401/403), when the agent sent one. */
    readonly rpcCode: number | null;
    constructor(message: string, rpcCode: number | null = null, options?: { cause?: unknown }) {
        super("a2a.remote_failed", message, options);
        this.rpcCode = rpcCode;
    }
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

function isLoopbackHost(rawUrl: string): boolean {
    try {
        return LOOPBACK_HOSTS.has(new URL(rawUrl).hostname);
    } catch {
        return false;
    }
}

/**
 * Local development only: with A2A_ALLOW_LOOPBACK_AGENTS=true, never in
 * production, and only while Mike itself is served from this machine
 * (API_PUBLIC_URL on a loopback host), an agent on this machine (http or
 * https on a loopback host) can be added, which the SSRF guard refuses
 * everywhere else. The last condition keeps a deployment that runs with
 * NODE_ENV=development from opening its own host to the flag.
 */
function loopbackAgentAllowed(rawUrl: string): boolean {
    if (process.env.NODE_ENV === "production" || process.env.A2A_ALLOW_LOOPBACK_AGENTS !== "true") return false;
    if (!isLoopbackHost(process.env.API_PUBLIC_URL ?? "")) return false;
    try {
        const url = new URL(rawUrl);
        return (url.protocol === "http:" || url.protocol === "https:") && LOOPBACK_HOSTS.has(url.hostname);
    } catch {
        return false;
    }
}

/** Check a URL Mike may send an agent's credentials to. */
export async function validateA2aUrl(rawUrl: string): Promise<string> {
    if (loopbackAgentAllowed(rawUrl)) return new URL(rawUrl).toString();
    return validateRemoteMcpUrl(rawUrl, A2A_URL_LABEL);
}

export async function a2aFetch(url: string, init: RequestInit): Promise<Response> {
    if (loopbackAgentAllowed(url)) return fetch(url, { ...init, redirect: "manual" });
    return guardedFetch(url, init, { label: A2A_URL_LABEL });
}

export async function readCapped(response: Response, maxBytes: number): Promise<string> {
    const reader = response.body?.getReader();
    if (!reader) throw new A2aRemoteError("The agent sent an empty response.");
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) {
            await reader.cancel().catch(() => undefined);
            throw new A2aRemoteError("The agent's response is too large.");
        }
        chunks.push(value);
    }
    return Buffer.concat(chunks).toString("utf8");
}

function parseJson(text: string): unknown {
    try {
        return JSON.parse(text);
    } catch (cause) {
        throw new A2aRemoteError("The agent's response is not JSON.", null, { cause });
    }
}

function asString(value: unknown, max: number): string | undefined {
    return typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined;
}

/** The skills of a card, cut to the fields Mike shows and a bounded count. */
export function cardSkills(card: Pick<A2aAgentCard, "skills">): A2aAgentSkill[] {
    return (Array.isArray(card.skills) ? card.skills : []).slice(0, MAX_SKILLS).flatMap((skill) => {
        const id = asString(skill?.id, 100);
        const name = asString(skill?.name, 100);
        if (!id || !name) return [];
        const description = asString(skill.description, 500);
        return [{ id, name, ...(description ? { description } : {}) }];
    });
}

/**
 * How the card asks callers to sign a person in: OAuth 2.0 authorization
 * code (or OpenID Connect), with the scopes its security requirements name.
 */
export type CardOAuth = {
    /** RFC 8414 or OpenID Connect discovery for the authorization server. */
    metadataUrl?: string;
    authorizationUrl?: string;
    tokenUrl?: string;
    /** The scopes the agent requires, plus offline_access when the scheme offers it. */
    scopes: string[];
};

/** What Mike keeps of a remote agent's card. */
export type RemoteAgentCard = {
    name: string;
    description?: string;
    /** The JSON-RPC interface Mike calls, at the card's own origin. */
    endpointUrl: string;
    supportsPush: boolean;
    supportsStreaming: boolean;
    skills: A2aAgentSkill[];
    /** Present when the agent takes a person's OAuth sign-in. */
    oauth?: CardOAuth;
};

const MAX_SCOPES = 30;
const SCOPE_PATTERN = /^[\x21\x23-\x5B\x5D-\x7E]{1,200}$/;

function scopeList(value: unknown): string[] {
    return (Array.isArray(value) ? value : []).filter(
        (scope): scope is string => typeof scope === "string" && SCOPE_PATTERN.test(scope),
    );
}

function httpUrl(value: unknown): string | undefined {
    if (typeof value !== "string" || value.length > 2048) return undefined;
    try {
        const url = new URL(value);
        return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : undefined;
    } catch {
        return undefined;
    }
}

/**
 * The card's OAuth sign-in, if it offers one: the first security requirement
 * that names an OAuth 2.0 scheme with the authorization-code flow, or an
 * OpenID Connect scheme. URLs are only parsed here; whoever uses them checks
 * them first.
 */
export function cardOAuth(card: Pick<A2aAgentCard, "securitySchemes" | "securityRequirements">): CardOAuth | undefined {
    const schemes = card.securitySchemes && typeof card.securitySchemes === "object" ? card.securitySchemes : {};
    const requirements = Array.isArray(card.securityRequirements) ? card.securityRequirements : [];
    // Without requirements, every scheme the card declares is a candidate.
    const candidates: [string, string[]][] = requirements.length
        ? requirements.flatMap((requirement) =>
              Object.entries(requirement?.schemes ?? {}).map(([name, value]) => [name, scopeList(value?.list)] as [string, string[]]),
          )
        : Object.keys(schemes).map((name) => [name, []] as [string, string[]]);
    for (const [name, required] of candidates) {
        const scheme = (schemes as Record<string, unknown>)[name] as Record<string, any> | undefined;
        if (!scheme || typeof scheme !== "object") continue;
        const oauth2 = scheme.oauth2SecurityScheme;
        const code = oauth2?.flows?.authorizationCode;
        if (code && typeof code === "object") {
            const offered = code.scopes && typeof code.scopes === "object" ? Object.keys(code.scopes) : [];
            return {
                metadataUrl: httpUrl(oauth2.oauth2MetadataUrl),
                authorizationUrl: httpUrl(code.authorizationUrl),
                tokenUrl: httpUrl(code.tokenUrl),
                scopes: withOfflineAccess(required, offered.includes("offline_access")),
            };
        }
        const oidc = scheme.openIdConnectSecurityScheme;
        if (oidc && typeof oidc === "object") {
            const metadataUrl = httpUrl(oidc.openIdConnectUrl);
            if (metadataUrl) return { metadataUrl, scopes: withOfflineAccess(required, true) };
        }
    }
    return undefined;
}

function withOfflineAccess(scopes: string[], offered: boolean): string[] {
    const all = offered && !scopes.includes("offline_access") ? [...scopes, "offline_access"] : scopes;
    return [...new Set(all)].slice(0, MAX_SCOPES);
}

function sameOrigin(a: URL, b: URL): boolean {
    return a.protocol === b.protocol && a.host.toLowerCase() === b.host.toLowerCase();
}

/**
 * Read an agent card and pick the interface Mike calls: A2A 1.x over
 * JSON-RPC, at the card's own origin. An interface elsewhere would receive
 * the agent's credentials, which were entered for the card's origin, so it
 * is never used.
 */
export async function fetchAgentCard(cardUrl: string, headers: Record<string, string>): Promise<RemoteAgentCard> {
    const url = await validateA2aUrl(cardUrl);
    const response = await a2aFetch(url, {
        method: "GET",
        headers: { accept: "application/json", ...headers },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new A2aRemoteError(`The agent card could not be read (HTTP ${response.status}).`);
    }
    const raw = parseJson(await readCapped(response, MAX_CARD_BYTES)) as Partial<A2aAgentCard> | null;
    const name = asString(raw?.name, 100);
    if (!raw || typeof raw !== "object" || !name || !Array.isArray(raw.supportedInterfaces))
        throw new A2aRemoteError("This is not an A2A 1.0 agent card: it needs a name and supportedInterfaces.");
    const cardOrigin = new URL(url);
    const usable = raw.supportedInterfaces.filter(
        (item) =>
            item &&
            typeof item.url === "string" &&
            typeof item.protocolBinding === "string" &&
            item.protocolBinding.toUpperCase() === A2A_JSONRPC_BINDING &&
            isSupportedA2aVersion(item.protocolVersion),
    );
    if (!usable.length)
        throw new A2aRemoteError("The agent card names no A2A 1.0 interface over JSON-RPC, which is what Mike speaks.");
    let endpointUrl: string | null = null;
    for (const item of usable) {
        let resolved: URL;
        try {
            resolved = new URL(item.url, url);
        } catch {
            continue;
        }
        if (!sameOrigin(resolved, cardOrigin) || resolved.toString().length > 2048) continue;
        endpointUrl = await validateA2aUrl(resolved.toString());
        break;
    }
    if (!endpointUrl)
        throw new A2aRemoteError(
            `The agent's interface is not at its card's origin (${cardOrigin.origin}), so it would not get the agent's credentials.`,
        );
    const description = asString(raw.description, 2000);
    const oauth = cardOAuth(raw as Pick<A2aAgentCard, "securitySchemes" | "securityRequirements">);
    return {
        name,
        ...(description ? { description } : {}),
        endpointUrl,
        supportsPush: raw.capabilities?.pushNotifications === true,
        supportsStreaming: raw.capabilities?.streaming === true,
        skills: cardSkills(raw as Pick<A2aAgentCard, "skills">),
        ...(oauth ? { oauth } : {}),
    };
}

function rpcBody(method: string, params: Record<string, unknown>): string {
    return JSON.stringify({ jsonrpc: "2.0", id: randomUUID(), method, params });
}

function rpcHeaders(headers: Record<string, string>, accept: string): Record<string, string> {
    return {
        "content-type": "application/json",
        accept,
        [A2A_VERSION_HEADER]: A2A_PROTOCOL_VERSION,
        ...headers,
    };
}

function refusedCredentials(status: number): A2aRemoteError {
    return new A2aRemoteError("The agent refused Mike's credentials.", status);
}

function rpcResult<T>(body: JsonRpcResponse<T> | null): T {
    if (!body || typeof body !== "object") throw new A2aRemoteError("The agent sent no JSON-RPC response.");
    if ("error" in body && body.error) {
        const code = typeof body.error.code === "number" ? body.error.code : null;
        throw new A2aRemoteError(`The agent answered with JSON-RPC error ${code ?? "unknown"}.`, code);
    }
    if (!("result" in body)) throw new A2aRemoteError("The agent's JSON-RPC response has no result.");
    return body.result;
}

async function rpc<T>(
    endpointUrl: string,
    headers: Record<string, string>,
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
): Promise<T> {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const response = await a2aFetch(endpointUrl, {
        method: "POST",
        headers: rpcHeaders(headers, "application/json"),
        body: rpcBody(method, params),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (response.status === 401 || response.status === 403) {
        await response.body?.cancel().catch(() => undefined);
        throw refusedCredentials(response.status);
    }
    if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new A2aRemoteError(`The agent answered HTTP ${response.status}.`);
    }
    return rpcResult(parseJson(await readCapped(response, MAX_RESPONSE_BYTES)) as JsonRpcResponse<T> | null);
}

function isTask(value: unknown): value is A2aTask {
    return (
        !!value &&
        typeof value === "object" &&
        typeof (value as A2aTask).id === "string" &&
        !!(value as A2aTask).status &&
        typeof (value as A2aTask).status === "object"
    );
}

function isMessage(value: unknown): value is A2aMessage {
    return !!value && typeof value === "object" && Array.isArray((value as A2aMessage).parts);
}

function boundedId(value: unknown): string | undefined {
    return typeof value === "string" && value && value.length <= MAX_ID_CHARS && !/[\u0000-\u001f]/.test(value)
        ? value
        : undefined;
}

/** What a remote agent said about a task, reduced to what Mike keeps. */
export type A2aOutcome = {
    state: A2aTaskState;
    /** Absent when the agent answered with a message and no task. */
    taskId?: string;
    contextId?: string;
    /** The agent's text: its artifacts, then its status message. */
    text: string;
};

export function outcomeOfTask(task: A2aTask): A2aOutcome {
    const taskId = boundedId(task.id);
    if (!taskId) throw new A2aRemoteError("The agent named its task by an id Mike cannot keep.");
    const contextId = boundedId(task.contextId);
    const artifacts = (Array.isArray(task.artifacts) ? task.artifacts : [])
        .map((artifact) => textOfParts(artifact?.parts))
        .filter(Boolean);
    const statusText = textOfParts(task.status?.message?.parts);
    return {
        state: fromWireState(task.status?.state),
        taskId,
        ...(contextId ? { contextId } : {}),
        text: [...artifacts, ...(statusText ? [statusText] : [])].join("\n\n"),
    };
}

function outcomeOfMessage(message: A2aMessage): A2aOutcome {
    const contextId = boundedId(message.contextId);
    return { state: "completed", ...(contextId ? { contextId } : {}), text: textOfParts(message.parts) };
}

/** Whether a remote task needs nothing more from Mike to move on: final, or asking. */
export function isSettledState(state: A2aTaskState): boolean {
    return A2A_SETTLED_STATES.has(state);
}

/**
 * Hand an agent one text message and return at once (returnImmediately): the
 * task it starts, in whatever state it is, or the agent's reply when it
 * answered straight away. With `push`, the agent is asked to tell Mike's
 * webhook when the task changes.
 */
export async function sendA2aMessage(
    endpointUrl: string,
    headers: Record<string, string>,
    message: { text: string; contextId?: string; taskId?: string },
    options: { push?: A2aPushNotificationConfig; signal?: AbortSignal } = {},
): Promise<A2aOutcome> {
    const result = await rpc<Record<string, unknown>>(
        endpointUrl,
        headers,
        A2A_METHODS.sendMessage,
        {
            message: {
                messageId: randomUUID(),
                role: "ROLE_USER",
                parts: [{ text: message.text }],
                ...(message.contextId ? { contextId: message.contextId } : {}),
                ...(message.taskId ? { taskId: message.taskId } : {}),
            },
            configuration: {
                returnImmediately: true,
                acceptedOutputModes: ["text/plain", "text/markdown", "application/json"],
                ...(options.push ? { taskPushNotificationConfig: options.push } : {}),
            },
        },
        options.signal,
    );
    if (result && isTask(result.task)) return outcomeOfTask(result.task);
    if (result && isMessage(result.message)) return outcomeOfMessage(result.message);
    throw new A2aRemoteError("The agent answered with neither a task nor a message.");
}

/** Read a task the agent has, by its id. */
export async function getA2aTask(
    endpointUrl: string,
    headers: Record<string, string>,
    taskId: string,
    signal?: AbortSignal,
): Promise<A2aOutcome> {
    const result = await rpc<unknown>(endpointUrl, headers, A2A_METHODS.getTask, { id: taskId }, signal);
    if (!isTask(result)) throw new A2aRemoteError("The agent answered GetTask without a task.");
    return outcomeOfTask(result);
}

/** Ask the agent to stop a task; best effort, its answer is not needed. */
export async function cancelA2aTask(endpointUrl: string, headers: Record<string, string>, taskId: string): Promise<void> {
    await rpc<unknown>(endpointUrl, headers, A2A_METHODS.cancelTask, { id: taskId });
}

/** The state an event of a task stream reports, if it reports one. */
export function streamEventState(event: unknown): A2aTaskState | null {
    if (!event || typeof event !== "object") return null;
    const value = event as Record<string, unknown>;
    if (value.message && isMessage(value.message)) return "completed";
    const status =
        (value.task as A2aTask | undefined)?.status ??
        (value.statusUpdate as { status?: { state?: unknown } } | undefined)?.status;
    return status ? fromWireState(status.state) : null;
}

/**
 * Split a server-sent event stream into the data of each event. An event
 * larger than `maxEventBytes` (UTF-8), complete or not, ends the stream.
 */
export async function* sseData(body: ReadableStream<Uint8Array>, maxEventBytes: number): AsyncGenerator<string> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    const tooLarge = (text: string) => Buffer.byteLength(text, "utf8") > maxEventBytes;
    let buffer = "";
    // A chunk ending in CR may be the first half of a CRLF: it is held until
    // the next chunk says, so the pair stays one line ending.
    let heldCr = false;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            // At the end a held CR is a line ending of its own.
            let text: string = (heldCr ? "\r" : "") + (done ? "" : decoder.decode(value, { stream: true }));
            heldCr = !done && text.endsWith("\r");
            if (heldCr) text = text.slice(0, -1);
            buffer += text.replace(/\r\n?/g, "\n");
            let boundary = buffer.indexOf("\n\n");
            while (boundary !== -1) {
                const block = buffer.slice(0, boundary);
                buffer = buffer.slice(boundary + 2);
                if (tooLarge(block)) throw new A2aRemoteError("An event of the agent's stream is too large.");
                const data = block
                    .split("\n")
                    .filter((line) => line.startsWith("data:"))
                    .map((line) => line.slice(5).replace(/^ /, ""))
                    .join("\n");
                if (data) yield data;
                boundary = buffer.indexOf("\n\n");
            }
            if (tooLarge(buffer)) throw new A2aRemoteError("An event of the agent's stream is too large.");
            if (done) break;
        }
    } finally {
        await reader.cancel().catch(() => undefined);
    }
}

/**
 * Hold the agent's task stream (SubscribeToTask) open until it reports a
 * settled state, the stream ends, or `signal` aborts. Returns the settled
 * state, or null when the stream ended or was stopped first. The events are
 * only a bell: the caller reads the task itself with getA2aTask.
 */
export async function awaitA2aTaskChange(
    endpointUrl: string,
    headers: Record<string, string>,
    taskId: string,
    signal: AbortSignal,
): Promise<A2aTaskState | null> {
    const response = await a2aFetch(endpointUrl, {
        method: "POST",
        headers: rpcHeaders(headers, "text/event-stream"),
        body: rpcBody(A2A_METHODS.subscribeToTask, { id: taskId }),
        signal,
    });
    if (response.status === 401 || response.status === 403) {
        await response.body?.cancel().catch(() => undefined);
        throw refusedCredentials(response.status);
    }
    if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new A2aRemoteError(`The agent answered HTTP ${response.status}.`);
    }
    if (!(response.headers.get("content-type") ?? "").includes("text/event-stream")) {
        // A refusal (a final task cannot be subscribed to) is plain JSON-RPC.
        rpcResult(parseJson(await readCapped(response, MAX_RESPONSE_BYTES)) as JsonRpcResponse<unknown> | null);
        return null;
    }
    if (!response.body) return null;
    try {
        for await (const data of sseData(response.body, MAX_RESPONSE_BYTES)) {
            const state = streamEventState(rpcResult(parseJson(data) as JsonRpcResponse<unknown> | null));
            if (state && isSettledState(state)) return state;
        }
    } catch (error) {
        if (signal.aborted) return null;
        throw error;
    }
    return null;
}
