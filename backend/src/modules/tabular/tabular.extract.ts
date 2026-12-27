// Extraction for the tabular-review module: the LLM cell-extraction helpers
// and document (PDF/DOCX/Office) text extraction.

import { cachedTextForModel } from "../../lib/documentTextCache";
import { runIsolatedExtraction } from "../../lib/extraction/isolated";
import {
    completeText,
    streamChatWithTools,
    type UsageContext,
    type UserApiKeys,
} from "../../lib/llm";
import { AppError } from "../../lib/appError";
import { reportModelFailure } from "../../lib/llm/providerFailureReport";
import { formatPromptSuffix } from "./tabular.prompt";
import { type CellResult, type Column } from "./tabular.shared";

// ---------------------------------------------------------------------------
// LLM extraction helpers
// ---------------------------------------------------------------------------

export async function queryTabularCell(
    model: string,
    filename: string,
    documentText: string,
    columnPrompt: string,
    usage: UsageContext,
    format?: string,
    tags?: string[],
    apiKeys?: UserApiKeys,
): Promise<CellResult | null> {
    const suffix = formatPromptSuffix(format as never, tags);
    const fullPrompt = `${columnPrompt}${suffix} If not found, state "Not Found". Leave all reasoning and explanation in the "reasoning" field only.`;

    const EXTRACTION_SYSTEM = `You are a legal document analyst. Return ONLY valid JSON:
{"summary": string, "flag": "green"|"grey"|"yellow"|"red", "reasoning": string}

The "summary" and "reasoning" field values may use markdown formatting (bullets, bold, italics, etc.) — the values are still plain JSON strings (escape newlines as \\n), but the text inside will be rendered as markdown in the UI.

The "summary" field must contain only the extracted value with inline citations — no explanation or reasoning. Every factual claim in "summary" must be followed immediately by a citation in the format [[document:SOURCE_DOCUMENT_ID||page:N||quote:exact quoted text]], using the exact source document ID shown before the supporting document. For spreadsheets, use [[document:SOURCE_DOCUMENT_ID||sheet:SHEET_NAME||cell:A1||quote:exact cell text]]. The quote must be a short verbatim excerpt (≤ 25 words) narrowly scoped to the specific claim. Do not have multiple claims share the same long quote; if two different statements need different evidence, give each its own short, precise quote. All reasoning and explanation belongs in "reasoning" only, which may also contain citations.`;

    let raw: string;
    try {
        raw = await completeText({
            model,
            systemPrompt: EXTRACTION_SYSTEM,
            user: `Document: ${filename}\n\n${documentText}\n\n---\nInstruction: ${fullPrompt}`,
            maxTokens: 2048,
            apiKeys,
            usage,
        });
    } catch (err) {
        // Reported once, here, under the kind that names the failure; the
        // provider's own error is the cause, so its class and HTTP status
        // reach Sentry as provider_error / dependency_status. The caller
        // answers its existing 500 and must not report again. Logging the
        // reported object (not the raw one) keeps the console bridge from
        // filing a second event.
        const failure = new AppError(
            "tabular.generation_failed",
            "Tabular cell completion failed",
            { cause: err },
        );
        // This cell has no account-remedy UI; keep its failure visible.
        reportModelFailure(failure, {}, "[queryTabularCell] completion failed");
        return null;
    }
    try {
        const parsed = JSON.parse(
            raw
                .replace(/^```(?:json)?\n?/i, "")
                .replace(/\n?```$/, "")
                .trim(),
        ) as {
            summary?: unknown;
            value?: unknown;
            flag?: unknown;
            reasoning?: unknown;
        };
        return {
            summary:
                String(parsed.summary ?? parsed.value ?? "").trim() ||
                "Not addressed",
            flag: (["green", "grey", "yellow", "red"] as const).includes(
                parsed.flag as "green",
            )
                ? (parsed.flag as "green")
                : "grey",
            reasoning: String(parsed.reasoning ?? ""),
        };
    } catch {
        return raw.trim()
            ? {
                  summary: raw.trim().slice(0, 500),
                  flag: "grey" as const,
                  reasoning: "",
              }
            : null;
    }
}

export async function generateChatTitle(
    model: string,
    firstUserMessage: string,
    usage: UsageContext,
    context?: { reviewTitle?: string | null; projectName?: string | null },
    apiKeys?: UserApiKeys,
): Promise<string | null> {
    try {
        const contextLines: string[] = [];
        if (context?.projectName)
            contextLines.push(`Project: ${context.projectName}`);
        if (context?.reviewTitle)
            contextLines.push(`Tabular review: ${context.reviewTitle}`);
        const contextBlock = contextLines.length
            ? `This chat is in the context of a tabular review.\n${contextLines.join("\n")}\n\n`
            : "";

        const raw = await completeText({
            model,
            user: `${contextBlock}Generate a short title (4-6 words) for a chat that starts with the message below. The title should reflect the user's specific question, not the review or project name. Return only the title, no punctuation, no quotes:\n\n${firstUserMessage}`,
            maxTokens: 64,
            apiKeys,
            usage,
        });
        return raw.trim().slice(0, 80) || null;
    } catch {
        return null;
    }
}

export async function queryTabularAllColumns(
    model: string,
    filename: string,
    documentText: string,
    columns: Column[],
    onResult: (columnIndex: number, result: CellResult) => Promise<void>,
    usage: UsageContext,
    apiKeys?: UserApiKeys,
    abortSignal?: AbortSignal,
    onActivity?: () => void,
    reportFailure: boolean | ((error: unknown) => boolean) = true,
): Promise<void> {
    const columnsDesc = columns
        .map((col) => {
            const suffix = formatPromptSuffix(col.format as never, col.tags);
            const fullPrompt = `${col.prompt}${suffix} If not found, state "Not Found".`;
            return `Column ${col.index} — "${col.name}": ${fullPrompt}`;
        })
        .join("\n");

    const SYSTEM = `You are a legal document analyst. Extract information for each column listed below.

For each column, output exactly one minified JSON object on its own line (no line breaks inside the JSON), then a newline. Process columns in order and output each result as soon as you finish it.

Line format:
{"column_index": <N>, "summary": <string>, "flag": <"green"|"grey"|"yellow"|"red">, "reasoning": <string>}

Rules:
- "summary": the extracted value with inline citations [[document:SOURCE_DOCUMENT_ID||page:N||quote:verbatim excerpt ≤25 words]] after every factual claim, using the exact source document ID shown before the supporting document. For spreadsheets, use [[document:SOURCE_DOCUMENT_ID||sheet:SHEET_NAME||cell:A1||quote:exact cell text]]. No explanation or reasoning here. Quotes must be narrowly scoped to the specific claim — extract only the exact supporting words, not the full surrounding sentence. Do not reuse one long quote across multiple statements; give each claim its own short, precise quote.
- "flag": green = standard/favorable, yellow = needs attention, red = problematic/unfavorable, grey = neutral/not found
- "reasoning": brief explanation of the extraction
- The "summary" and "reasoning" string VALUES may use markdown (bullets, bold, italics, etc.) — escape newlines as \\n inside the JSON string. This markdown is rendered in the UI.
- Output ONLY the JSON lines themselves. Do NOT wrap the response in markdown code fences (e.g. \`\`\`json), and do not add any preamble or summary.`;

    const sourcePrefix = `Document: ${filename}\n\n${documentText}`;
    const USER = `${sourcePrefix}\n\n---\nColumns to extract:\n${columnsDesc}`;

    let contentBuffer = "";
    const pending: Promise<unknown>[] = [];

    const processLine = async (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        try {
            const parsed = JSON.parse(trimmed) as {
                column_index?: unknown;
                summary?: unknown;
                flag?: unknown;
                reasoning?: unknown;
            };
            if (typeof parsed.column_index !== "number") return;
            const col = columns.find((c) => c.index === parsed.column_index);
            if (!col) return;
            await onResult(parsed.column_index, {
                summary: String(parsed.summary ?? "").trim() || "Not addressed",
                flag: (["green", "grey", "yellow", "red"] as const).includes(
                    parsed.flag as "green",
                )
                    ? (parsed.flag as CellResult["flag"])
                    : "grey",
                reasoning: String(parsed.reasoning ?? ""),
            });
        } catch {
            // malformed line — skip
        }
    };

    // Preserve any partial lines before re-throwing the stream failure. An abort
    // is not logged because it is the caller stopping the run; provider failures
    // return to the row orchestrator so the generation stream can surface an
    // actionable error such as a rejected API key.
    let streamError: unknown;
    try {
        await streamChatWithTools({
            model,
            systemPrompt: SYSTEM,
            messages: [{ role: "user", content: USER }],
            sourcePrefixLength: sourcePrefix.length,
            tools: [],
            apiKeys,
            usage,
            abortSignal,
            callbacks: {
                onActivity,
                onContentDelta: (delta) => {
                    contentBuffer += delta;
                    let newlineIdx: number;
                    while ((newlineIdx = contentBuffer.indexOf("\n")) !== -1) {
                        const completedLine = contentBuffer.slice(
                            0,
                            newlineIdx,
                        );
                        contentBuffer = contentBuffer.slice(newlineIdx + 1);
                        pending.push(processLine(completedLine));
                    }
                },
            },
        });
    } catch (err) {
        streamError = err;
        if (
            !abortSignal?.aborted &&
            (typeof reportFailure === "function" ? reportFailure(err) : reportFailure)
        ) {
            // Inline callers report here (a run says whether the failure is
            // new to it); queue callers let the runner own retries and severity. Reported once, here, under the kind that names the failure, with
            // the provider's error as the cause (provider_error and
            // dependency_status come from it). The raw error is still what is
            // rethrown: the row orchestrator classifies it for the grid, and
            // its own log of it is a warning, not a second event.
            const failure = new AppError(
                "tabular.generation_failed",
                "Tabular row completion stream failed",
                { cause: err },
            );
            reportModelFailure(
                failure,
                {},
                "[queryTabularAllColumns] stream failed",
            );
        }
    }

    if (contentBuffer.trim()) pending.push(processLine(contentBuffer));
    await Promise.all(pending);
    if (streamError) throw streamError;
}

// ---------------------------------------------------------------------------
// Document text extraction
// ---------------------------------------------------------------------------

export {
    extractDocxMarkdown,
    extractPdfMarkdown,
} from "../../lib/extraction/documentMarkdown";

/**
 * Canonical accepted-view source text, matching the durable search index.
 * Keep the historical name for callers; Markdown decoration must not depend
 * on whether indexing finished. Parsing stays in the bounded worker.
 */
export async function extractDocumentMarkdown(
    loadSource: () => Promise<ArrayBuffer | null>,
    fileType: string | null | undefined,
): Promise<string> {
    const extracted = await runIsolatedExtraction("documentText", loadSource, {
        fileType: fileType ?? "",
    });
    return cachedTextForModel({
        revision: "", text: extracted.text,
        textlessPageCount: extracted.textlessPageCount ?? 0,
    });
}
