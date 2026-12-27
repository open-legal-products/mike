import { completeWithProvider, streamWithProvider } from "./providers";
import type {
    StreamChatParams,
    StreamChatResult,
    UsageContext,
    UserApiKeys,
} from "./types";

export * from "./types";
export * from "./models";

/**
 * Who a call's tokens are recorded against is required here, the door every
 * caller uses, so a new call site cannot go unrecorded.
 */
export async function streamChatWithTools(
    params: StreamChatParams & { usage: UsageContext },
): Promise<StreamChatResult> {
    return streamWithProvider(params);
}

export async function completeText(params: {
    model: string;
    systemPrompt?: string;
    user: string;
    maxTokens?: number;
    abortSignal?: AbortSignal;
    apiKeys?: UserApiKeys;
    usage: UsageContext;
}): Promise<string> {
    return completeWithProvider(params);
}
