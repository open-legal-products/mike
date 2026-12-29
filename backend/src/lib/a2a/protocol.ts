// The Agent2Agent (A2A) protocol shapes Mike reads and writes: protocol
// version 1.0, JSON-RPC binding, as the A2A SDKs put it on the wire
// (ProtoJSON: `ROLE_USER`, `TASK_STATE_WORKING`, parts as `{ text }`). Only
// what Mike uses is declared: text parts, tasks, the send, get, cancel and
// subscribe methods, and push notification configs. Both directions share
// these types: Mike's own A2A endpoint (modules/a2a) and its client for
// remote agents (lib/a2a/client.ts).
//
// Inside Mike a task's state is its short name ("working", "input-required"),
// as the spec's prose spells it; the wire names are converted at the edge.

export const A2A_PROTOCOL_VERSION = "1.0";
/** The request header naming the protocol version a client speaks. */
export const A2A_VERSION_HEADER = "A2A-Version";
export const A2A_JSONRPC_BINDING = "JSONRPC";

/** Whether a protocol version is one Mike speaks: 1.x. */
export function isSupportedA2aVersion(version: unknown): boolean {
    return typeof version === "string" && (version === "1" || version.startsWith("1."));
}

export type A2aPart = {
    text?: string;
    raw?: string;
    url?: string;
    data?: unknown;
    mediaType?: string;
    filename?: string;
    metadata?: Record<string, unknown>;
};

export type A2aRole = "ROLE_USER" | "ROLE_AGENT";

export type A2aMessage = {
    messageId: string;
    role: A2aRole;
    parts: A2aPart[];
    contextId?: string;
    taskId?: string;
    metadata?: Record<string, unknown>;
};

/** A task's state, as Mike names it. */
export type A2aTaskState =
    | "submitted"
    | "working"
    | "input-required"
    | "auth-required"
    | "completed"
    | "canceled"
    | "failed"
    | "rejected"
    | "unknown";

const WIRE_STATES: Record<Exclude<A2aTaskState, "unknown">, string> = {
    submitted: "TASK_STATE_SUBMITTED",
    working: "TASK_STATE_WORKING",
    "input-required": "TASK_STATE_INPUT_REQUIRED",
    "auth-required": "TASK_STATE_AUTH_REQUIRED",
    completed: "TASK_STATE_COMPLETED",
    canceled: "TASK_STATE_CANCELED",
    failed: "TASK_STATE_FAILED",
    rejected: "TASK_STATE_REJECTED",
};
const STATES_BY_WIRE = new Map(
    Object.entries(WIRE_STATES).map(([state, wire]) => [wire, state as A2aTaskState]),
);

export function toWireState(state: A2aTaskState): string {
    return state === "unknown" ? "TASK_STATE_UNSPECIFIED" : WIRE_STATES[state];
}

/** A wire state as Mike names it; anything unrecognised is "unknown". */
export function fromWireState(wire: unknown): A2aTaskState {
    return (typeof wire === "string" && STATES_BY_WIRE.get(wire)) || "unknown";
}

/** States after which a task changes no more. */
export const A2A_TERMINAL_STATES: ReadonlySet<A2aTaskState> = new Set([
    "completed",
    "canceled",
    "failed",
    "rejected",
]);

/** States in which a task waits for its caller: final, or asking for something. */
export const A2A_SETTLED_STATES: ReadonlySet<A2aTaskState> = new Set([
    ...A2A_TERMINAL_STATES,
    "input-required",
    "auth-required",
]);

export type A2aArtifact = {
    artifactId: string;
    name?: string;
    parts: A2aPart[];
};

export type A2aTaskStatus = { state: string; message?: A2aMessage; timestamp?: string };

export type A2aTask = {
    id: string;
    contextId: string;
    status: A2aTaskStatus;
    artifacts?: A2aArtifact[];
    history?: A2aMessage[];
    metadata?: Record<string, unknown>;
};

/** Where a remote agent pushes a task's updates (SendMessageConfiguration). */
export type A2aPushNotificationConfig = {
    url: string;
    /** The legacy secret, sent back in `X-A2A-Notification-Token`. */
    token?: string;
    /** Sent back as the Authorization header: `<scheme> <credentials>`. */
    authentication?: { scheme: string; credentials?: string };
};

export type A2aAgentSkill = {
    id: string;
    name: string;
    description?: string;
    tags?: string[];
};

export type A2aAgentInterface = {
    url: string;
    protocolBinding: string;
    protocolVersion: string;
};

export type A2aAgentCard = {
    name: string;
    description: string;
    version: string;
    supportedInterfaces: A2aAgentInterface[];
    capabilities: { streaming?: boolean; pushNotifications?: boolean; extendedAgentCard?: boolean };
    defaultInputModes: string[];
    defaultOutputModes: string[];
    skills: A2aAgentSkill[];
    securitySchemes?: Record<string, unknown>;
    securityRequirements?: { schemes: Record<string, { list: string[] }> }[];
};

export type JsonRpcId = string | number | null;

export type JsonRpcError = { code: number; message: string; data?: unknown };

export type JsonRpcResponse<T> =
    | { jsonrpc: "2.0"; id: JsonRpcId; result: T }
    | { jsonrpc: "2.0"; id: JsonRpcId; error: JsonRpcError };

/** JSON-RPC and A2A error codes. */
export const A2A_ERRORS = {
    parse: -32700,
    invalidRequest: -32600,
    methodNotFound: -32601,
    invalidParams: -32602,
    internal: -32603,
    taskNotFound: -32001,
    taskNotCancelable: -32002,
    pushNotificationNotSupported: -32003,
    unsupportedOperation: -32004,
    contentTypeNotSupported: -32005,
    invalidAgentResponse: -32006,
    versionNotSupported: -32009,
} as const;

/** The JSON-RPC methods of A2A 1.0 that Mike knows by name. */
export const A2A_METHODS = {
    sendMessage: "SendMessage",
    sendStreamingMessage: "SendStreamingMessage",
    getTask: "GetTask",
    listTasks: "ListTasks",
    cancelTask: "CancelTask",
    subscribeToTask: "SubscribeToTask",
    createPushConfig: "CreateTaskPushNotificationConfig",
    getPushConfig: "GetTaskPushNotificationConfig",
    listPushConfigs: "ListTaskPushNotificationConfigs",
    deletePushConfig: "DeleteTaskPushNotificationConfig",
    getExtendedAgentCard: "GetExtendedAgentCard",
} as const;

/** The text of every text part, joined. */
export function textOfParts(parts: unknown): string {
    if (!Array.isArray(parts)) return "";
    return parts
        .flatMap((part) =>
            part && typeof part === "object" && typeof (part as A2aPart).text === "string"
                ? [(part as A2aPart).text as string]
                : [],
        )
        .join("\n\n");
}
