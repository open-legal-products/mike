import { AwsV4Signer } from "aws4fetch";

import type { Db } from "../../lib/supabase";
import {
    bedrockCredentials,
    bedrockServiceUrl,
    envBedrockCredentials,
    sameBedrockCredentials,
    type BedrockCredentials,
} from "../../lib/llm/cloudProviders";
import { getEffectiveApiKeys } from "../../lib/providerCredentials/index";
import { catalogFailureReason } from "./models.compatible";
import type { CatalogModel, CatalogResult } from "./models.types";

function modelId(value: unknown): value is string {
    return typeof value === "string" && value.length > 0 && value.length <= 200 && !/\s/.test(value);
}

/**
 * The headers that authenticate a catalog GET: the API key as a bearer
 * token, or the access key's SigV4 signature for the "bedrock" service.
 */
async function catalogAuthHeaders(
    url: string,
    credentials: BedrockCredentials,
): Promise<Record<string, string>> {
    if ("apiKey" in credentials) {
        return { Authorization: `Bearer ${credentials.apiKey}` };
    }
    const signed = await new AwsV4Signer({
        url,
        method: "GET",
        service: "bedrock",
        region: credentials.region,
        accessKeyId: credentials.accessKeyId,
        secretAccessKey: credentials.secretAccessKey,
        sessionToken: credentials.sessionToken,
    }).sign();
    return Object.fromEntries(signed.headers);
}

/** Regional foundation models and account-visible inference profiles. No keys leave the backend. */
export async function listBedrockModels(
    db: Db,
    userId: string,
    orgId?: string | null,
): Promise<CatalogResult> {
    // Reading the user's keys is Mike's own work: a failure there is an
    // internal error to log, not a provider outage.
    let credentials: ReturnType<typeof bedrockCredentials>;
    try {
        credentials = bedrockCredentials(
            await getEffectiveApiKeys(userId, orgId, db),
        );
    } catch (error) {
        return { ok: false, kind: "error", error };
    }
    if (!credentials) return {
        ok: false, kind: "missing_api_key", code: "missing_api_key",
        detail: "An Amazon Bedrock API key and AWS region are required to list models.",
    };
    const auth = credentials;
    try {
        // Operator application profiles contain private account identifiers.
        const env = envBedrockCredentials();
        const operatorAccount = !!env && sameBedrockCredentials(env, auth);
        const base = bedrockServiceUrl("bedrock", auth.region);
        const signal = AbortSignal.timeout(15_000);
        const read = async (path: string): Promise<Record<string, unknown>> => {
            const url = `${base}${path}`;
            const response = await fetch(url, {
                headers: await catalogAuthHeaders(url, auth),
                redirect: "error", signal,
            });
            // Do not retain provider response bodies: they may contain account or credential details.
            if (!response.ok) throw new Error(`Bedrock model catalog request failed (${response.status})`);
            const payload: unknown = await response.json();
            if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("Invalid Bedrock catalog response");
            return payload as Record<string, unknown>;
        };
        const models = new Map<string, CatalogModel>();
        const foundation = await read("/foundation-models?byOutputModality=TEXT");
        if (!Array.isArray(foundation.modelSummaries)) throw new Error("Invalid Bedrock foundation model list");
        const textArns = new Set<string>();
        for (const model of foundation.modelSummaries) {
            if (!model || !modelId(model.modelId) || !model.outputModalities?.includes("TEXT") || model.modelLifecycle?.status === "LEGACY") continue;
            if (typeof model.modelArn === "string") textArns.add(model.modelArn);
            if (!model.inferenceTypesSupported?.includes("ON_DEMAND")) continue;
            models.set(model.modelId, { id: model.modelId, label: typeof model.modelName === "string" ? model.modelName : model.modelId });
        }
        // Foundation ARNs in cross-region profiles differ only in their
        // region, so profiles are matched on the part after
        // ":foundation-model/" — computed once here, not once per foundation
        // model for every model of every profile.
        const foundationSuffix = (arn: string) => arn.split(":foundation-model/")[1];
        const textModelSuffixes = new Set([...textArns].map(foundationSuffix));
        let token: string | undefined;
        const seen = new Set<string>();
        do {
            const profiles = await read(`/inference-profiles?maxResults=1000${token ? `&nextToken=${encodeURIComponent(token)}` : ""}`);
            if (!Array.isArray(profiles.inferenceProfileSummaries)) throw new Error("Invalid Bedrock inference profile list");
            for (const profile of profiles.inferenceProfileSummaries) {
                if (!profile || !modelId(profile.inferenceProfileId) || profile.status !== "ACTIVE") continue;
                if (operatorAccount && (profile.type !== "SYSTEM_DEFINED" || profile.inferenceProfileId.startsWith("arn:"))) continue;
                const isText = Array.isArray(profile.models) && profile.models.some((entry: { modelArn?: unknown }) =>
                    typeof entry?.modelArn === "string" && textModelSuffixes.has(foundationSuffix(entry.modelArn)));
                if (!isText) continue;
                models.set(profile.inferenceProfileId, { id: profile.inferenceProfileId, label: typeof profile.inferenceProfileName === "string" ? profile.inferenceProfileName : profile.inferenceProfileId });
            }
            token = typeof profiles.nextToken === "string" && profiles.nextToken ? profiles.nextToken : undefined;
            if (token && (seen.has(token) || seen.size >= 100)) throw new Error("Invalid Bedrock catalog pagination");
            if (token) seen.add(token);
        } while (token);
        return { ok: true, models: [...models.values()].sort((a, b) => a.label.localeCompare(b.label)) };
    } catch (error) {
        return { ok: false, kind: "upstream", error: new Error(`Amazon Bedrock model catalog could not be loaded: ${catalogFailureReason(error)}`) };
    }
}
