// Runs one TextToolMarkupFilter scenario and prints its visible text as JSON.
// textToolMarkupTermination.test.ts runs this in a child process it can kill:
// a synchronous loop in the filter cannot be interrupted by a Vitest timeout,
// so running it in the test worker would hang the whole suite.
import { localModelToleranceMiddleware } from "../llm/localModelMiddleware";
import { TextToolMarkupFilter } from "../llm/toolCallParsing";

/* eslint-disable @typescript-eslint/no-explicit-any */
type AnyPart = any;

const STOP = { unified: "stop", raw: "stop" } as const;
const USAGE = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

function filterChunks(chunks: string[]): string[] {
    const filter = new TextToolMarkupFilter();
    return [...chunks.map((chunk) => filter.feed(chunk)), filter.flush()];
}

async function streamedText(stream: ReadableStream<AnyPart>): Promise<string> {
    let text = "";
    for await (const part of stream as any) {
        if (part.type === "text-delta") text += part.delta;
    }
    return text;
}

function streamOf(parts: AnyPart[]): ReadableStream<AnyPart> {
    return new ReadableStream<AnyPart>({
        start(controller) {
            for (const part of parts) controller.enqueue(part);
            controller.close();
        },
    });
}

function generated(text: string) {
    return {
        content: [{ type: "text", text }],
        finishReason: STOP,
        usage: USAGE,
        warnings: [],
    };
}

async function middlewareGenerate(text: string): Promise<string> {
    const result = await localModelToleranceMiddleware().wrapGenerate!({
        doGenerate: async () => generated(text),
        doStream: async () => {
            throw new Error("unused");
        },
        params: {},
        model: {},
    } as AnyPart);
    return result.content
        .filter((part: AnyPart) => part.type === "text")
        .map((part: AnyPart) => part.text)
        .join("");
}

async function middlewareStream(
    deltas: string[],
    params: AnyPart,
): Promise<string> {
    const result = await localModelToleranceMiddleware().wrapStream!({
        doGenerate: async () => generated(deltas.join("")),
        doStream: async () => ({
            stream: streamOf([
                { type: "stream-start", warnings: [] },
                { type: "text-start", id: "t1" },
                ...deltas.map((delta) => ({
                    type: "text-delta",
                    id: "t1",
                    delta,
                })),
                { type: "text-end", id: "t1" },
                { type: "finish", usage: USAGE, finishReason: STOP },
            ]),
        }),
        params,
        model: {},
    } as AnyPart);
    return streamedText(result.stream);
}

const TOOLS = [{ type: "function", name: "lookup", inputSchema: {} }];

const scenarios: Record<string, () => unknown> = {
    "filter-leading-tag": () => filterChunks(["<b>Summary</b>"]),
    "filter-leading-lt": () => filterChunks(["< 5"]),
    "filter-split-chunk": () => filterChunks(["See the <t", "able> below"]),
    "filter-lone-lt-chunk": () => filterChunks(["<", "b>", " text <i>"]),
    "middleware-generate": () => middlewareGenerate("<b>Summary</b>"),
    "middleware-stream-tools": () =>
        middlewareStream(["< 5 days"], { tools: TOOLS }),
    "middleware-stream-text": () =>
        middlewareStream(["See the <t", "able> below"], {}),
};

const name = process.argv[2] ?? "";
const scenario = scenarios[name];
if (!scenario) {
    process.stderr.write(`unknown scenario: ${name}\n`);
    process.exit(2);
}
Promise.resolve(scenario()).then(
    (result) => {
        process.stdout.write(JSON.stringify(result));
    },
    (error) => {
        process.stderr.write(String(error));
        process.exit(1);
    },
);
