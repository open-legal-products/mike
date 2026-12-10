/**
 * The model layer's behavioural contract: what streamWithProvider's and
 * completeWithProvider's implementations must do, written only against
 * StreamChatParams, its callbacks and what the model was sent. Each layer
 * registers the suite with its own driver (see driver.ts).
 *
 * The notice strings below are copied, not imported: callers and stored
 * conversations depend on the exact text, so every layer must produce it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { UserFacingError } from "../../../userFacingError";
import type {
  NormalizedToolCall,
  NormalizedToolResult,
  OpenAIToolSchema,
  StreamCallbacks,
  StreamChatParams,
} from "../../types";
import {
  answer,
  call,
  callTools,
  fail,
  failOnce,
  respond,
  say,
  stall,
  think,
  type MakeDriver,
  type RecordedMessage,
} from "./driver";

export const LENGTH_NOTICE =
  "\n\n_Stopped early: this response reached the model's output limit. Asking for one part at a time will get the rest._";

export const stepLimitNotice = (maxIterations: number) =>
  `\n\n_Stopped after ${maxIterations} tool-call rounds without finishing. This is a step limit, not a length limit — narrowing the request, or pointing at fewer documents, usually resolves it._`;

export const FOLLOW_UP_FINISH_REASON = "follow-up";
export const INTERRUPTED_FINISH_REASON = "interrupted";

const READ: OpenAIToolSchema = {
  type: "function",
  function: {
    name: "read_document",
    description: "Read a document.",
    parameters: {
      type: "object",
      properties: { doc_id: { type: "string" } },
      required: ["doc_id"],
    },
  },
};

const CITE: OpenAIToolSchema = {
  type: "function",
  function: {
    name: "cite_sources",
    description: "Record citations.",
    parameters: { type: "object", properties: { citations: { type: "array" } } },
  },
};

const TOOLS = [READ, CITE];

const FOLLOW_UP = { tool: "cite_sources", instruction: "Record [1] now." };
const citeInput = { citations: [{ ref: 1 }] };

const resultFor = (call: NormalizedToolCall) => `result of ${call.id}`;

const okRunTools = async (
  calls: NormalizedToolCall[],
): Promise<NormalizedToolResult[]> =>
  calls.map((c) => ({ tool_use_id: c.id, content: resultFor(c) }));

/** Let any step the layer starts in the background reach the model. */
const tick = () => new Promise((r) => setTimeout(r, 30));

/** streaming.ts's isAbortError: an error satisfying this is a silent user cancel. */
const readsAsCancel = (e: unknown) => {
  const rec = e as { name?: unknown; message?: unknown };
  return rec.name === "AbortError" || rec.message === "Stream aborted.";
};

const caught = async (pending: Promise<unknown>): Promise<unknown> => {
  try {
    await pending;
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to fail");
};

type Event =
  | ["text", string]
  | ["reasoning", string]
  | ["reasoningEnd"]
  | ["inputStart", string, string]
  | ["callStart", NormalizedToolCall]
  | ["run", NormalizedToolCall[]]
  | ["notice", string]
  | ["usage", unknown, string];

/**
 * Records every callback in order. Adjacent text or reasoning deltas are
 * merged: how a layer chunks a block is not part of the contract.
 */
function recorder(options: { notices?: boolean } = { notices: true }) {
  const events: Event[] = [];
  const push = (event: Event) => {
    const last = events.at(-1);
    if (
      last &&
      (event[0] === "text" || event[0] === "reasoning") &&
      last[0] === event[0]
    ) {
      last[1] += event[1];
    } else {
      events.push(event);
    }
  };
  const callbacks: StreamCallbacks = {
    onContentDelta: (text) => push(["text", text]),
    onReasoningDelta: (text) => push(["reasoning", text]),
    onReasoningBlockEnd: () => push(["reasoningEnd"]),
    onToolInputStart: ({ id, name }) => push(["inputStart", id, name]),
    onToolCallStart: (c) => push(["callStart", c]),
    onUsage: (usage, finishReason) => push(["usage", usage, finishReason]),
    ...(options.notices ? { onStopNotice: (text: string) => push(["notice", text]) } : {}),
  };
  const batches: NormalizedToolCall[][] = [];
  const runTools = async (calls: NormalizedToolCall[]) => {
    batches.push(calls);
    push(["run", calls]);
    return okRunTools(calls);
  };
  const of = <K extends Event[0]>(kind: K) =>
    events.filter((e): e is Extract<Event, [K, ...unknown[]]> => e[0] === kind);
  return {
    events,
    batches,
    callbacks,
    runTools,
    text: () => of("text").map((e) => e[1]).join(""),
    of,
    /** Events without usage, for ordering assertions. */
    flow: () => events.filter((e) => e[0] !== "usage"),
  };
}

const params = (overrides: Partial<StreamChatParams> = {}): StreamChatParams => ({
  model: "contract-model",
  systemPrompt: "S",
  messages: [{ role: "user", content: "go" }],
  tools: TOOLS,
  maxIterations: 5,
  ...overrides,
});

const toolResults = (messages: RecordedMessage[]) =>
  messages.filter((m): m is Extract<RecordedMessage, { role: "tool" }> => m.role === "tool");

export type ContractSuiteOptions = {
  /** Case titles this layer does not meet yet; each is reported as skipped. */
  skip?: readonly string[];
};

export function defineContractSuite(
  name: string,
  makeDriver: MakeDriver,
  options: ContractSuiteOptions = {},
) {
  const test = (title: string, fn: () => Promise<void>) =>
    (options.skip?.includes(title) ? it.skip : it)(title, fn);

  describe(`model layer contract: ${name}`, () => {
    afterEach(() => {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    });

    describe("text and reasoning", () => {
      test("streams text deltas in order and returns them as fullText", async () => {
        const driver = await makeDriver([respond("stop", [say("Hello"), say(", world.")])]);
        const r = recorder();

        const result = await driver.stream(params({ callbacks: r.callbacks }));

        expect(result.fullText).toBe("Hello, world.");
        expect(r.flow()).toEqual([["text", "Hello, world."]]);
        expect(driver.requests).toHaveLength(1);
      });

      test("streams reasoning before the text and ends the reasoning block", async () => {
        const driver = await makeDriver([respond("stop", [think("Weighing it."), say("Answer.")])]);
        const r = recorder();

        const result = await driver.stream(params({ callbacks: r.callbacks }));

        expect(r.flow()).toEqual([
          ["reasoning", "Weighing it."],
          ["reasoningEnd"],
          ["text", "Answer."],
        ]);
        expect(result.fullText).toBe("Answer.");
      });

      test("ends each of several reasoning blocks", async () => {
        const driver = await makeDriver([
          respond("stop", [think("First."), say("One. "), think("Second."), say("Two.")]),
        ]);
        const r = recorder();

        const result = await driver.stream(params({ callbacks: r.callbacks }));

        expect(r.flow()).toEqual([
          ["reasoning", "First."],
          ["reasoningEnd"],
          ["text", "One. "],
          ["reasoning", "Second."],
          ["reasoningEnd"],
          ["text", "Two."],
        ]);
        expect(result.fullText).toBe("One. Two.");
      });

      test("joins the text of every step into fullText without a separator", async () => {
        const driver = await makeDriver([
          respond("tool-calls", [say("Let me check."), call("c1", "read_document", { doc_id: "doc-0" })]),
          answer("Done."),
        ]);
        const r = recorder();

        const result = await driver.stream(
          params({ callbacks: r.callbacks, runTools: r.runTools }),
        );

        expect(result.fullText).toBe("Let me check.Done.");
        expect(r.text()).toBe(result.fullText);
      });

      test("reports activity while the model writes, including a tool-only step", async () => {
        const driver = await makeDriver([
          callTools(call("c1", "read_document", { doc_id: "doc-0" })),
          answer("Done."),
        ]);
        const seen: string[] = [];

        await driver.stream(
          params({
            callbacks: {
              onActivity: () => seen.push("activity"),
              onContentDelta: () => seen.push("text"),
            },
            runTools: async (calls) => {
              seen.push("run");
              return okRunTools(calls);
            },
          }),
        );

        const run = seen.indexOf("run");
        expect(seen.slice(0, run)).toContain("activity");
        expect(seen.slice(run)).toContain("activity");
        expect(seen.at(-1)).toBe("text");
      });
    });

    describe("tool calls", () => {
      test("runs one tool call and sends its result back on the next step", async () => {
        const driver = await makeDriver([
          callTools(call("c1", "read_document", { doc_id: "doc-0" })),
          answer("Done."),
        ]);
        const r = recorder();

        const result = await driver.stream(
          params({ callbacks: r.callbacks, runTools: r.runTools }),
        );

        const c1 = { id: "c1", name: "read_document", input: { doc_id: "doc-0" } };
        expect(r.flow()).toEqual([
          ["inputStart", "c1", "read_document"],
          ["callStart", c1],
          ["run", [c1]],
          ["text", "Done."],
        ]);
        expect(result.fullText).toBe("Done.");
        expect(driver.requests).toHaveLength(2);
        expect(driver.requests[1].messages.slice(-2)).toEqual([
          { role: "assistant", text: "", toolCalls: [c1] },
          { role: "tool", id: "c1", name: "read_document", output: "result of c1", isError: false },
        ]);
      });

      test("runs the parallel calls of one step as one batch and matches results by id", async () => {
        const driver = await makeDriver([
          callTools(
            call("c1", "read_document", { doc_id: "doc-0" }),
            call("c2", "read_document", { doc_id: "doc-1" }),
          ),
          answer("Done."),
        ]);
        const r = recorder();
        const batches: NormalizedToolCall[][] = [];

        await driver.stream(
          params({
            callbacks: r.callbacks,
            runTools: async (calls) => {
              batches.push(calls);
              return (await okRunTools(calls)).reverse();
            },
          }),
        );

        expect(batches).toEqual([
          [
            { id: "c1", name: "read_document", input: { doc_id: "doc-0" } },
            { id: "c2", name: "read_document", input: { doc_id: "doc-1" } },
          ],
        ]);
        // Each call is announced before it runs.
        expect(r.of("inputStart").map((e) => e[1])).toEqual(["c1", "c2"]);
        expect(r.of("callStart").map((e) => e[1].id)).toEqual(["c1", "c2"]);
        expect(toolResults(driver.requests[1].messages)).toEqual([
          { role: "tool", id: "c1", name: "read_document", output: "result of c1", isError: false },
          { role: "tool", id: "c2", name: "read_document", output: "result of c2", isError: false },
        ]);
      });

      test("loops through several tool steps until the model answers", async () => {
        const driver = await makeDriver([
          callTools(call("c1", "read_document", { doc_id: "doc-0" })),
          callTools(call("c2", "read_document", { doc_id: "doc-1" })),
          callTools(call("c3", "cite_sources", citeInput)),
          answer("Done."),
        ]);
        const r = recorder();

        const result = await driver.stream(
          params({ callbacks: r.callbacks, runTools: r.runTools }),
        );

        expect(result.fullText).toBe("Done.");
        expect(r.batches.map((b) => b.map((c) => c.id))).toEqual([["c1"], ["c2"], ["c3"]]);
        expect(driver.requests).toHaveLength(4);
        expect(toolResults(driver.requests[3].messages).map((m) => m.id)).toEqual([
          "c1",
          "c2",
          "c3",
        ]);
        expect(r.of("usage").map((e) => e[2])).toEqual([
          "tool-calls",
          "tool-calls",
          "tool-calls",
          "stop",
        ]);
        // Every step sends the same system prompt.
        expect(driver.requests.map((q) => q.system)).toEqual(["S", "S", "S", "S"]);
      });

      test("keeps the text written beside a tool call in the next request", async () => {
        const driver = await makeDriver([
          respond("tool-calls", [say("Let me check."), call("c1", "read_document", { doc_id: "doc-0" })]),
          answer("Done."),
        ]);

        await driver.stream(params({ runTools: okRunTools }));

        expect(driver.requests[1].messages.at(-2)).toEqual({
          role: "assistant",
          text: "Let me check.",
          toolCalls: [{ id: "c1", name: "read_document", input: { doc_id: "doc-0" } }],
        });
      });

      test("works with no tools at all", async () => {
        const driver = await makeDriver([answer("Plain.")]);
        const runTools = vi.fn(okRunTools);

        const result = await driver.stream(params({ tools: undefined, runTools }));

        expect(result.fullText).toBe("Plain.");
        expect(driver.requests[0].tools).toEqual([]);
        expect(driver.requests[0].toolsAllowed).toBe(false);
        expect(runTools).not.toHaveBeenCalled();
      });
    });

    describe("invalid tool calls", () => {
      test("marks a call with malformed JSON invalid, never runs it, and tells the model", async () => {
        const driver = await makeDriver([
          callTools(call("c1", "read_document", '{"doc_id":')),
          answer("Recovered."),
        ]);
        const r = recorder();
        const runTools = vi.fn(r.runTools);

        const result = await driver.stream(params({ callbacks: r.callbacks, runTools }));

        expect(r.of("callStart")).toEqual([
          ["callStart", { id: "c1", name: "read_document", input: {}, invalid: true }],
        ]);
        expect(runTools).not.toHaveBeenCalled();
        const [told] = toolResults(driver.requests[1].messages);
        expect(told).toMatchObject({ id: "c1", name: "read_document", isError: true });
        expect(told.output).toContain("read_document");
        expect(result.fullText).toBe("Recovered.");
      });

      test("runs only the valid call when a malformed one shares its step", async () => {
        const driver = await makeDriver([
          callTools(
            call("c1", "read_document", { doc_id: "doc-0" }),
            call("c2", "read_document", '{"doc_id": "doc-1"'),
          ),
          answer("Done."),
        ]);
        const r = recorder();

        await driver.stream(params({ callbacks: r.callbacks, runTools: r.runTools }));

        expect(r.batches).toEqual([
          [{ id: "c1", name: "read_document", input: { doc_id: "doc-0" } }],
        ]);
        const results = toolResults(driver.requests[1].messages);
        expect(results.map((m) => [m.id, m.isError])).toEqual([
          ["c1", false],
          ["c2", true],
        ]);
        expect(results[0].output).toBe("result of c1");
      });

      test("answers a call to an unknown tool with the tools that exist, and goes on", async () => {
        const driver = await makeDriver([
          callTools(call("c1", "nonexistent_tool", { x: 1 })),
          answer("Recovered."),
        ]);
        const r = recorder();
        const runTools = vi.fn(r.runTools);

        const result = await driver.stream(params({ callbacks: r.callbacks, runTools }));

        expect(r.of("callStart")).toEqual([
          ["callStart", { id: "c1", name: "nonexistent_tool", input: { x: 1 }, invalid: true }],
        ]);
        expect(runTools).not.toHaveBeenCalled();
        const [told] = toolResults(driver.requests[1].messages);
        expect(told).toMatchObject({ id: "c1", name: "nonexistent_tool", isError: true });
        expect(told.output).toContain("nonexistent_tool");
        expect(told.output).toContain("read_document");
        expect(result.fullText).toBe("Recovered.");
      });

      test("enforce: arguments that do not match the schema never run and the model is told why", async () => {
        vi.stubEnv("TOOL_INPUT_VALIDATION", "enforce");
        const driver = await makeDriver([
          callTools(call("c1", "read_document", { other: 1 })),
          callTools(call("c2", "read_document", { doc_id: "doc-0" })),
          answer("Done."),
        ]);
        const r = recorder();

        const result = await driver.stream(
          params({ callbacks: r.callbacks, runTools: r.runTools }),
        );

        expect(r.of("callStart")[0]).toEqual([
          "callStart",
          { id: "c1", name: "read_document", input: { other: 1 }, invalid: true },
        ]);
        expect(r.batches).toEqual([
          [{ id: "c2", name: "read_document", input: { doc_id: "doc-0" } }],
        ]);
        const [told] = toolResults(driver.requests[1].messages);
        expect(told).toMatchObject({ id: "c1", isError: true });
        expect(told.output).toContain(
          "The arguments for read_document do not match its schema: /doc_id: missing (required). Nothing ran. Correct the arguments and call the tool again.",
        );
        expect(result.fullText).toBe("Done.");
      });

      test("log: arguments that do not match the schema still run as written", async () => {
        vi.stubEnv("TOOL_INPUT_VALIDATION", "log");
        vi.spyOn(console, "warn").mockImplementation(() => {});
        const driver = await makeDriver([
          callTools(call("c1", "read_document", { other: 1 })),
          answer("Done."),
        ]);
        const r = recorder();

        await driver.stream(params({ callbacks: r.callbacks, runTools: r.runTools }));

        expect(r.batches).toEqual([
          [{ id: "c1", name: "read_document", input: { other: 1 } }],
        ]);
      });
    });

    describe("tool failures", () => {
      test("a tool's own abort, when the user did not stop the turn, is a failure, not a cancel", async () => {
        const driver = await makeDriver([callTools(call("c1", "read_document", { doc_id: "doc-0" }))]);
        const cause = new DOMException("tool transport reset", "AbortError");

        const error = await caught(
          driver.stream(
            params({
              runTools: async () => {
                throw cause;
              },
            }),
          ),
        );

        expect(error).toMatchObject({ name: "Error", message: "tool transport reset", cause });
        expect(readsAsCancel(error)).toBe(false);
        await tick();
        expect(driver.requests).toHaveLength(1);
      });

      test("a tool that stops the turn and then fails reports its own failure", async () => {
        const driver = await makeDriver([callTools(call("c1", "read_document", { doc_id: "doc-0" }))]);
        const controller = new AbortController();
        const failure = new Error("document lookup failed");

        const error = await caught(
          driver.stream(
            params({
              abortSignal: controller.signal,
              runTools: async () => {
                controller.abort();
                throw failure;
              },
            }),
          ),
        );

        expect(error).toBe(failure);
        await tick();
        expect(driver.requests).toHaveLength(1);
      });

      test("a runTools failure ends the turn with the same error and no further step", async () => {
        class Pause extends Error {}
        const pause = new Pause("Waiting for user input.");
        const driver = await makeDriver([
          callTools(call("c1", "read_document", { doc_id: "doc-0" })),
          answer("never requested"),
        ]);

        const error = await caught(
          driver.stream(
            params({
              runTools: async () => {
                throw pause;
              },
            }),
          ),
        );

        expect(error).toBe(pause);
        await tick();
        expect(driver.requests).toHaveLength(1);
      });

      test("a missing tool result names the call and ends the turn", async () => {
        const driver = await makeDriver([
          callTools(call("c1", "read_document", { doc_id: "doc-0" })),
          answer("never requested"),
        ]);

        await expect(
          driver.stream(params({ runTools: async () => [] })),
        ).rejects.toThrow("Tool read_document returned no result for call c1.");
        await tick();
        expect(driver.requests).toHaveLength(1);
      });
    });

    describe("step limit", () => {
      test("stops at maxIterations and names the step limit", async () => {
        const driver = await makeDriver([
          callTools(call("c1", "read_document", { doc_id: "doc-0" })),
          callTools(call("c2", "read_document", { doc_id: "doc-1" })),
          answer("never requested"),
        ]);
        const r = recorder();

        const result = await driver.stream(
          params({ maxIterations: 2, callbacks: r.callbacks, runTools: r.runTools }),
        );

        expect(result.fullText).toBe(stepLimitNotice(2));
        expect(r.of("notice")).toEqual([["notice", stepLimitNotice(2)]]);
        expect(r.text()).toBe("");
        // The last step's calls still run; only their results go unanswered.
        expect(r.batches.map((b) => b.map((c) => c.id))).toEqual([["c1"], ["c2"]]);
        await tick();
        expect(driver.requests).toHaveLength(2);
      });

      test("streams the notice as content when the caller takes no separate notice", async () => {
        const driver = await makeDriver([
          respond("tool-calls", [say("Checking. "), call("c1", "read_document", { doc_id: "doc-0" })]),
        ]);
        const r = recorder({ notices: false });

        const result = await driver.stream(
          params({ maxIterations: 1, callbacks: r.callbacks, runTools: r.runTools }),
        );

        expect(result.fullText).toBe(`Checking. ${stepLimitNotice(1)}`);
        expect(r.text()).toBe(result.fullText);
      });

      test("allows 16 steps when maxIterations is not given", async () => {
        const driver = await makeDriver([
          ...Array.from({ length: 16 }, (_, i) =>
            callTools(call(`c${i}`, "read_document", { doc_id: `doc-${i}` })),
          ),
          answer("never requested"),
        ]);

        const result = await driver.stream(
          params({ maxIterations: undefined, runTools: okRunTools }),
        );

        expect(driver.requests).toHaveLength(16);
        expect(result.fullText).toBe(stepLimitNotice(16));
      });

      test("says nothing when the model answers on its last allowed step", async () => {
        const driver = await makeDriver([
          callTools(call("c1", "read_document", { doc_id: "doc-0" })),
          answer("Done."),
        ]);
        const r = recorder();

        const result = await driver.stream(
          params({ maxIterations: 2, callbacks: r.callbacks, runTools: r.runTools }),
        );

        expect(result.fullText).toBe("Done.");
        expect(r.of("notice")).toEqual([]);
      });

      test("finishWithoutToolsOnLastStep forbids tool calls on the last step only", async () => {
        const driver = await makeDriver([
          callTools(call("c1", "read_document", { doc_id: "doc-0" })),
          callTools(call("c2", "read_document", { doc_id: "doc-1" })),
          answer("Brief."),
        ]);
        const r = recorder();

        const result = await driver.stream(
          params({
            maxIterations: 3,
            finishWithoutToolsOnLastStep: true,
            callbacks: r.callbacks,
            runTools: r.runTools,
          }),
        );

        expect(result.fullText).toBe("Brief.");
        expect(driver.requests.map((q) => q.toolsAllowed)).toEqual([true, true, false]);
        expect(r.of("notice")).toEqual([]);
      });

      test("a call on the step that forbids tools fails the turn, announced and run never", async () => {
        const driver = await makeDriver([
          respond("tool-calls", [say("Brief. "), call("c1", "read_document", { doc_id: "doc-0" })]),
        ]);
        const r = recorder();

        const error = await caught(
          driver.stream(
            params({
              maxIterations: 1,
              finishWithoutToolsOnLastStep: true,
              callbacks: r.callbacks,
              runTools: r.runTools,
            }),
          ),
        );

        expect((error as Error).message).toBe(
          "Model response contained a tool call even though tool choice was none.",
        );
        expect(r.flow()).toEqual([["text", "Brief. "]]);
        // The request was made and is billed, though its step never ended.
        expect(r.of("usage").map((e) => e[2])).toEqual([INTERRUPTED_FINISH_REASON]);
        expect(r.batches).toEqual([]);
        await tick();
        expect(driver.requests).toHaveLength(1);
      });
    });

    describe("stop notices", () => {
      test("names the output limit when the model is cut off", async () => {
        const truncated = "Answer [1] that was cut mid-sen";
        const driver = await makeDriver([respond("length", [say(truncated)])]);
        const r = recorder();

        const result = await driver.stream(params({ callbacks: r.callbacks }));

        expect(r.flow()).toEqual([
          ["text", truncated],
          ["notice", LENGTH_NOTICE],
        ]);
        expect(result.fullText).toBe(truncated + LENGTH_NOTICE);
      });

      test("streams the output-limit notice as content when the caller takes no separate notice", async () => {
        const driver = await makeDriver([respond("length", [say("Partial.")])]);
        const r = recorder({ notices: false });

        const result = await driver.stream(params({ callbacks: r.callbacks }));

        expect(result.fullText).toBe(`Partial.${LENGTH_NOTICE}`);
        expect(r.text()).toBe(result.fullText);
      });

      test("gives no notice for a normal completion", async () => {
        const driver = await makeDriver([answer("Finished.")]);
        const r = recorder();

        const result = await driver.stream(params({ callbacks: r.callbacks }));

        expect(result.fullText).toBe("Finished.");
        expect(r.of("notice")).toEqual([]);
      });
    });

    describe("follow-up step", () => {
      test("runs only its tool after a finished answer and keeps its output out of the answer", async () => {
        const driver = await makeDriver([
          answer("Answer [1]."),
          respond("tool-calls", [
            think("Recording."),
            say("Recording now."),
            call("late", "cite_sources", citeInput),
          ]),
        ]);
        const r = recorder();
        const followUp = vi.fn(() => FOLLOW_UP);

        const result = await driver.stream(
          params({ followUp, callbacks: r.callbacks, runTools: r.runTools }),
        );

        const late = { id: "late", name: "cite_sources", input: citeInput };
        expect(followUp).toHaveBeenCalledExactlyOnceWith("Answer [1].");
        expect(result.fullText).toBe("Answer [1].");
        // The AI SDK may run the tool before its call is reported here, so
        // only what is reported is fixed, not that order.
        expect(r.flow().slice(0, 2)).toEqual([
          ["text", "Answer [1]."],
          ["inputStart", "late", "cite_sources"],
        ]);
        expect(r.of("callStart")).toEqual([["callStart", late]]);
        expect(r.batches).toEqual([[late]]);
        expect(r.of("reasoning")).toEqual([]);
        // The step continues the conversation: the answer, then the instruction.
        const sent = driver.requests[1];
        expect(sent.messages.slice(-2)).toEqual([
          { role: "assistant", text: "Answer [1].", toolCalls: [] },
          { role: "user", text: FOLLOW_UP.instruction },
        ]);
        // Every tool stays defined, so earlier calls remain valid history.
        expect(sent.tools).toEqual(["read_document", "cite_sources"]);
        // Its result is not sent back for another step.
        await tick();
        expect(driver.requests).toHaveLength(2);
      });

      test("runs and reports no other tool the model calls in that step", async () => {
        const driver = await makeDriver([
          answer("Answer [1]."),
          callTools(
            call("other", "read_document", { doc_id: "doc-0" }),
            call("late", "cite_sources", citeInput),
          ),
        ]);
        const r = recorder();

        await driver.stream(
          params({ followUp: () => FOLLOW_UP, callbacks: r.callbacks, runTools: r.runTools }),
        );

        expect(r.of("inputStart")).toEqual([["inputStart", "late", "cite_sources"]]);
        expect(r.of("callStart").map((e) => e[1].id)).toEqual(["late"]);
        expect(r.batches.map((b) => b.map((c) => c.id))).toEqual([["late"]]);
      });

      test("reports its tokens with the follow-up finish reason, once its tool has run", async () => {
        const driver = await makeDriver([
          answer("Answer [1]."),
          callTools(call("late", "cite_sources", citeInput)),
        ]);
        const r = recorder();

        await driver.stream(
          params({ followUp: () => FOLLOW_UP, callbacks: r.callbacks, runTools: r.runTools }),
        );

        expect(r.of("usage").map((e) => e[2])).toEqual(["stop", FOLLOW_UP_FINISH_REASON]);
        expect(r.events.map((e) => e[0]).filter((kind) => kind === "run" || kind === "usage")).toEqual([
          "usage",
          "run",
          "usage",
        ]);
      });

      test("runs no step when the check asks for nothing", async () => {
        const driver = await makeDriver([answer("Answer.")]);

        await driver.stream(params({ followUp: () => null, runTools: okRunTools }));

        await tick();
        expect(driver.requests).toHaveLength(1);
      });

      test("runs no step for a tool the request does not offer", async () => {
        const driver = await makeDriver([answer("Answer [1].")]);

        const result = await driver.stream(
          params({ tools: [READ], followUp: () => FOLLOW_UP, runTools: okRunTools }),
        );

        expect(result.fullText).toBe("Answer [1].");
        await tick();
        expect(driver.requests).toHaveLength(1);
      });

      test("does not check an answer cut off at the output limit", async () => {
        const driver = await makeDriver([respond("length", [say("Answer [1] that was cut")])]);
        const followUp = vi.fn(() => FOLLOW_UP);

        await driver.stream(params({ followUp, runTools: okRunTools }));

        expect(followUp).not.toHaveBeenCalled();
        expect(driver.requests).toHaveLength(1);
      });

      test("does not check a run halted by the step limit", async () => {
        const driver = await makeDriver([
          callTools(call("c1", "read_document", { doc_id: "doc-0" })),
        ]);
        const followUp = vi.fn(() => FOLLOW_UP);

        await driver.stream(params({ maxIterations: 1, followUp, runTools: okRunTools }));

        expect(followUp).not.toHaveBeenCalled();
        await tick();
        expect(driver.requests).toHaveLength(1);
      });

      test("does not run after a last step that had to be tool-free", async () => {
        const driver = await makeDriver([
          callTools(call("c1", "read_document", { doc_id: "doc-0" })),
          answer("Answer [1]."),
        ]);
        const followUp = vi.fn(() => FOLLOW_UP);

        await driver.stream(
          params({
            maxIterations: 2,
            finishWithoutToolsOnLastStep: true,
            followUp,
            runTools: okRunTools,
          }),
        );

        expect(followUp).not.toHaveBeenCalled();
        await tick();
        expect(driver.requests).toHaveLength(2);
      });

      test("still runs when such a run answered before its last step", async () => {
        const driver = await makeDriver([
          answer("Answer [1]."),
          callTools(call("late", "cite_sources", citeInput)),
        ]);
        const followUp = vi.fn(() => FOLLOW_UP);

        await driver.stream(
          params({
            maxIterations: 2,
            finishWithoutToolsOnLastStep: true,
            followUp,
            runTools: okRunTools,
          }),
        );

        expect(followUp).toHaveBeenCalledOnce();
        expect(driver.requests).toHaveLength(2);
      });

      test("keeps the finished answer when the follow-up step fails", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        const driver = await makeDriver([
          answer("Answer [1]."),
          fail({ message: "provider down" }),
        ]);

        const result = await driver.stream(
          params({ followUp: () => FOLLOW_UP, runTools: okRunTools }),
        );

        expect(result.fullText).toBe("Answer [1].");
      });

      test("reports the follow-up step's tokens once when its tool fails, and keeps the finished answer", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        const driver = await makeDriver([
          answer("Answer [1]."),
          callTools(call("late", "cite_sources", citeInput)),
        ]);
        const r = recorder();

        const result = await driver.stream(
          params({
            followUp: () => FOLLOW_UP,
            callbacks: r.callbacks,
            runTools: async () => {
              throw new Error("tool failed");
            },
          }),
        );

        expect(result.fullText).toBe("Answer [1].");
        expect(r.of("usage").map((e) => e[2])).toEqual(["stop", FOLLOW_UP_FINISH_REASON]);
      });

      test("still ends the turn when the user stops it during the follow-up step", async () => {
        const controller = new AbortController();
        const driver = await makeDriver([
          answer("Answer [1]."),
          callTools(call("late", "cite_sources", citeInput)),
        ]);

        await expect(
          driver.stream(
            params({
              abortSignal: controller.signal,
              followUp: () => FOLLOW_UP,
              runTools: async (calls) => {
                controller.abort();
                return okRunTools(calls);
              },
            }),
          ),
        ).rejects.toThrow();
      });
    });

    describe("usage", () => {
      test("reports each step's tokens and finish reason, cache reads and writes included", async () => {
        const driver = await makeDriver([
          respond("tool-calls", [call("c1", "read_document", { doc_id: "doc-0" })], {
            inputTokens: 12,
            outputTokens: 3,
          }),
          answer("Done.", {
            inputTokens: 20,
            outputTokens: 7,
            cacheReadTokens: 8,
            cacheWriteTokens: 4,
          }),
        ]);
        const r = recorder();

        await driver.stream(params({ callbacks: r.callbacks, runTools: r.runTools }));

        const usage = r.of("usage");
        expect(usage.map((e) => e[2])).toEqual(["tool-calls", "stop"]);
        // A step the provider reports no cache use for may leave the fields out.
        const [first] = usage.map((e) => e[1] as Record<string, number>);
        expect(first).toMatchObject({ inputTokens: 12, outputTokens: 3 });
        expect(first.cacheReadTokens ?? 0).toBe(0);
        expect(first.cacheWriteTokens ?? 0).toBe(0);
        expect(usage[1][1]).toEqual({
          inputTokens: 20,
          outputTokens: 7,
          cacheReadTokens: 8,
          cacheWriteTokens: 4,
        });
      });

      test("reports a step's usage once its tools have run, and a step whose batch fails once, as interrupted", async () => {
        const driver = await makeDriver([
          callTools(call("c1", "read_document", { doc_id: "doc-0" })),
          callTools(call("c2", "read_document", { doc_id: "doc-1" })),
        ]);
        const r = recorder();
        let batches = 0;
        const runTools = async (calls: NormalizedToolCall[]) => {
          if (++batches === 2) throw new Error("tool failed");
          return r.runTools(calls);
        };

        await expect(
          driver.stream(params({ callbacks: r.callbacks, runTools })),
        ).rejects.toThrow("tool failed");

        // The second request was made and is billed whatever became of its
        // tools; no step follows it.
        expect(r.events.filter((e) => e[0] === "run" || e[0] === "usage").map((e) => e[0])).toEqual([
          "run",
          "usage",
          "usage",
        ]);
        expect(r.of("usage").map((e) => e[2])).toEqual(["tool-calls", INTERRUPTED_FINISH_REASON]);
        expect(r.of("usage")[1][1]).toEqual(r.of("usage")[0][1]);
      });

      test("reports a step that pauses for the user once, as interrupted, and keeps the pause", async () => {
        const driver = await makeDriver([
          callTools(call("c1", "read_document", { doc_id: "doc-0" })),
          answer("never requested"),
        ]);
        const r = recorder();
        class Pause extends Error {}
        const pause = new Pause("Waiting for user input.");

        const error = await caught(
          driver.stream(
            params({
              callbacks: r.callbacks,
              runTools: async () => {
                throw pause;
              },
            }),
          ),
        );

        expect(error).toBe(pause);
        expect(r.of("usage").map((e) => e[2])).toEqual([INTERRUPTED_FINISH_REASON]);
        await tick();
        expect(driver.requests).toHaveLength(1);
      });

      test("reports a step stopped while its tools run once", async () => {
        const controller = new AbortController();
        const driver = await makeDriver([
          callTools(call("c1", "read_document", { doc_id: "doc-0" })),
          answer("never requested"),
        ]);
        const r = recorder();
        let release = () => {};
        const running = new Promise<void>((resolve) => {
          release = resolve;
        });

        const error = await caught(
          driver.stream(
            params({
              abortSignal: controller.signal,
              callbacks: r.callbacks,
              runTools: async (calls) => {
                controller.abort();
                await running;
                return okRunTools(calls);
              },
            }),
          ),
        );
        release();
        await tick();

        expect(readsAsCancel(error)).toBe(true);
        expect(r.of("usage").map((e) => e[2])).toEqual([INTERRUPTED_FINISH_REASON]);
      });

      test("reports nothing for a request the provider failed", async () => {
        const driver = await makeDriver([fail({ message: "upstream exploded" })]);
        const r = recorder();

        await caught(driver.stream(params({ callbacks: r.callbacks })));

        expect(r.of("usage")).toEqual([]);
      });

      test("reports a step cut off at the output limit as length", async () => {
        const driver = await makeDriver([respond("length", [say("Cut")])]);
        const r = recorder();

        await driver.stream(params({ callbacks: r.callbacks }));

        expect(r.of("usage").map((e) => e[2])).toEqual(["length"]);
      });
    });

    describe("abort", () => {
      test("a stop while the model is writing ends the turn as a cancel", async () => {
        const controller = new AbortController();
        const driver = await makeDriver([stall([say("partial")]), answer("never requested")]);
        const deltas: string[] = [];

        const error = await caught(
          driver.stream(
            params({
              abortSignal: controller.signal,
              callbacks: {
                onContentDelta: (text) => {
                  deltas.push(text);
                  controller.abort();
                },
              },
              runTools: okRunTools,
            }),
          ),
        );

        expect(readsAsCancel(error)).toBe(true);
        expect(deltas.join("")).toBe("partial");
        await tick();
        expect(driver.requests).toHaveLength(1);
      });

      test("a stop while tools run ends the turn at once, without another step", async () => {
        const controller = new AbortController();
        const driver = await makeDriver([
          callTools(call("c1", "read_document", { doc_id: "doc-0" })),
          answer("never requested"),
        ]);
        // The batch is still running when the turn must end: streaming.ts
        // records what it ran on its own.
        let release = () => {};
        const running = new Promise<void>((resolve) => {
          release = resolve;
        });

        const error = await caught(
          driver.stream(
            params({
              abortSignal: controller.signal,
              runTools: async (calls) => {
                controller.abort();
                await running;
                return okRunTools(calls);
              },
            }),
          ),
        );
        release();

        expect(readsAsCancel(error)).toBe(true);
        await tick();
        expect(driver.requests).toHaveLength(1);
      });

      test("an already-aborted signal is a cancel with no output", async () => {
        const controller = new AbortController();
        controller.abort();
        const driver = await makeDriver([answer("never shown")]);
        const r = recorder();

        const error = await caught(
          driver.stream(
            params({ abortSignal: controller.signal, callbacks: r.callbacks }),
          ),
        );

        expect(readsAsCancel(error)).toBe(true);
        expect(r.text()).toBe("");
      });
    });

    describe("provider errors", () => {
      test("a failure before any output rejects with the provider's message", async () => {
        const driver = await makeDriver([fail({ message: "upstream exploded" })]);
        const r = recorder();

        const error = await caught(driver.stream(params({ callbacks: r.callbacks })));

        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toBe("upstream exploded");
        expect(readsAsCancel(error)).toBe(false);
        expect(r.flow()).toEqual([]);
      });

      test("a failure after some output streams that output, then rejects", async () => {
        const driver = await makeDriver([fail({ message: "connection reset" }, [say("partial")])]);
        const r = recorder();

        const error = await caught(driver.stream(params({ callbacks: r.callbacks })));

        expect((error as Error).message).toBe("connection reset");
        expect(r.text()).toBe("partial");
      });

      test("a failure that only looks like a cancel is not one", async () => {
        const driver = await makeDriver([fail({ message: "Stream aborted." })]);

        const error = await caught(driver.stream(params()));

        expect(readsAsCancel(error)).toBe(false);
        expect((error as Error).message).toContain("Stream aborted.");
      });

      test("a transient failure before any output is retried, and the turn goes on", async () => {
        const driver = await makeDriver([
          failOnce({ message: "overloaded", status: 503 }),
          answer("Recovered."),
        ]);
        const r = recorder();

        const result = await driver.stream(params({ callbacks: r.callbacks }));

        expect(result.fullText).toBe("Recovered.");
        expect(r.text()).toBe("Recovered.");
        expect(driver.requests).toHaveLength(2);
      });

      for (const [status, guidance] of [
        [401, "was rejected"],
        [429, "rate limit or quota reached"],
      ] as const) {
        test(`turns a provider HTTP ${status} into guidance for the user`, async () => {
          const driver = await makeDriver([fail({ message: "provider request failed", status })]);

          const error = await caught(driver.stream(params()));

          expect(error).toBeInstanceOf(UserFacingError);
          expect((error as Error).message).toContain(guidance);
        });
      }
    });

    describe("conversation sent upstream", () => {
      const history = [
        { role: "user" as const, content: "q1" },
        { role: "assistant" as const, content: "a1", reasoning: "why a1" },
        { role: "user" as const, content: "q2" },
      ];

      test("sends the system prompt and the conversation as given", async () => {
        const driver = await makeDriver([answer("a2")]);

        await driver.stream(params({ systemPrompt: "You are Mike.", messages: history }));

        expect(driver.requests[0].system).toBe("You are Mike.");
        expect(driver.requests[0].messages).toEqual([
          { role: "user", text: "q1" },
          { role: "assistant", text: "a1", toolCalls: [] },
          { role: "user", text: "q2" },
        ]);
        expect(driver.requests[0].tools).toEqual(["read_document", "cite_sources"]);
        expect(driver.requests[0].toolsAllowed).toBe(true);
      });

      test("sends stored reasoning back only to a model that replays it", async () => {
        const plain = await makeDriver([answer("a2")]);
        const replaying = await makeDriver([answer("a2")], { replayReasoning: true });

        await plain.stream(params({ messages: history }));
        await replaying.stream(params({ messages: history }));

        expect(plain.requests[0].messages[1]).toEqual({
          role: "assistant",
          text: "a1",
          toolCalls: [],
        });
        expect(replaying.requests[0].messages[1]).toEqual({
          role: "assistant",
          text: "a1",
          reasoning: "why a1",
          toolCalls: [],
        });
      });
    });

    describe("one-shot completion", () => {
      test("returns the model's text without its reasoning", async () => {
        const driver = await makeDriver([respond("stop", [think("Hmm."), say("A title")])]);

        const text = await driver.complete({ systemPrompt: "Name it.", user: "the chat" });

        expect(text).toBe("A title");
        expect(driver.requests).toEqual([
          {
            system: "Name it.",
            messages: [{ role: "user", text: "the chat" }],
            tools: [],
            toolsAllowed: false,
            maxOutputTokens: 512,
          },
        ]);
      });

      test("sends maxTokens as the output limit and no system prompt when none is given", async () => {
        const driver = await makeDriver([answer("Short.")]);

        await driver.complete({ user: "u", maxTokens: 64 });

        expect(driver.requests[0].system).toBeUndefined();
        expect(driver.requests[0].maxOutputTokens).toBe(64);
      });

      test("rejects with the provider's own error, unconverted", async () => {
        const driver = await makeDriver([fail({ message: "provider request failed", status: 429 })]);

        const error = await caught(driver.complete({ user: "u" }));

        expect(error).not.toBeInstanceOf(UserFacingError);
        expect((error as Error).message).toBe("provider request failed");
      });
    });
  });
}
