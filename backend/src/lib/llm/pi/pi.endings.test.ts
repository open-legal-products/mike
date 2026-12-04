/**
 * How a step's blocks and the step itself end, against a provider on
 * 127.0.0.1: final text a provider hands over only when its block ends, and
 * the content filters Pi reports as something else. Filters are checked
 * against the web's layer on the same stream: the desktop layer must end the
 * turn as the AI SDK does.
 */
import type { ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  googleChunk,
  namedEvent,
  sseHead,
  startLoopbackProvider,
  type LoopbackProvider,
} from "../__tests__/loopbackProvider";
import { streamWithProvider } from "../providers";
import type { StreamChatParams, StreamChatResult } from "../types";
import { streamPi } from "./index";

const servers: LoopbackProvider[] = [];
const realFetch = globalThis.fetch;

/** A loopback provider every request is sent to, whatever its URL. */
async function provider(answer: (res: ServerResponse) => void): Promise<void> {
  const server = await startLoopbackProvider((_request, res) => answer(res));
  servers.push(server);
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    return realFetch(`${server.url}${url.pathname}${url.search}`, init);
  });
}

beforeEach(() => {
  for (const name of ["OPENAI_API_KEY", "GEMINI_API_KEY", "MIKE_DESKTOP_BACKEND"]) vi.stubEnv(name, "");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

const OPENAI = { model: "gpt-6.1-sol", apiKeys: { openai: "sk-test-123456" } };
const GEMINI = { model: "gemini-3.8-flash", apiKeys: { gemini: "g-key-123456" } };

type Seen = {
  result?: StreamChatResult;
  error?: string;
  text: string;
  reasoning: string;
  finishes: string[];
  followUps: string[];
};

/** One turn through a layer, with what its callbacks saw. */
async function run(
  layer: (params: StreamChatParams) => Promise<StreamChatResult>,
  target: Pick<StreamChatParams, "model" | "apiKeys">,
): Promise<Seen> {
  const seen: Seen = { text: "", reasoning: "", finishes: [], followUps: [] };
  try {
    seen.result = await layer({
      ...target,
      systemPrompt: "S",
      messages: [{ role: "user", content: "go" }],
      callbacks: {
        onContentDelta: (delta) => (seen.text += delta),
        onReasoningDelta: (delta) => (seen.reasoning += delta),
        onUsage: (_usage, finish) => seen.finishes.push(finish ?? ""),
      },
      followUp: (fullText) => {
        seen.followUps.push(fullText);
        return null;
      },
    });
  } catch (error) {
    seen.error = error instanceof Error ? error.message : String(error);
  }
  return seen;
}

const USAGE = { input_tokens: 10, output_tokens: 5, total_tokens: 15 };

type MessagePart = { type: "output_text"; text: string } | { type: "refusal"; refusal: string };

/**
 * A Responses message whose text streams as `deltas` (refusal deltas when
 * `refusal`), with `final` as the parts output_item.done hands over.
 */
function responsesMessage(
  res: ServerResponse,
  options: {
    reasoning?: string;
    deltas: string[];
    refusal?: boolean;
    final: MessagePart[];
    end?: { status: string; incomplete_details?: { reason: string } };
  },
) {
  sseHead(res);
  const output: unknown[] = [];
  const response = { id: "resp_1", model: "gpt-6.1-sol", created_at: 0 };
  namedEvent(res, { type: "response.created", response: { ...response, status: "in_progress", output: [] } } as never);
  if (options.reasoning !== undefined) {
    const reasoning = { type: "reasoning", id: "rs_1", summary: [] };
    namedEvent(res, { type: "response.output_item.added", output_index: 0, item: reasoning } as never);
    const done = { ...reasoning, summary: [{ type: "summary_text", text: options.reasoning }] };
    namedEvent(res, { type: "response.output_item.done", output_index: 0, item: done } as never);
    output.push(done);
  }
  const index = output.length;
  const item = { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] };
  namedEvent(res, { type: "response.output_item.added", output_index: index, item } as never);
  for (const delta of options.deltas) {
    namedEvent(res, {
      type: options.refusal ? "response.refusal.delta" : "response.output_text.delta",
      output_index: index,
      item_id: "msg_1",
      content_index: 0,
      delta,
    } as never);
  }
  if (options.refusal) {
    namedEvent(res, {
      type: "response.refusal.done",
      output_index: index,
      item_id: "msg_1",
      content_index: 0,
      refusal: options.deltas.join(""),
    } as never);
  }
  const done = {
    ...item,
    status: "completed",
    content: options.final.map((part) => (part.type === "output_text" ? { ...part, annotations: [] } : part)),
  };
  namedEvent(res, { type: "response.output_item.done", output_index: index, item: done } as never);
  output.push(done);
  const end = options.end ?? { status: "completed" };
  namedEvent(res, {
    type: end.status === "incomplete" ? "response.incomplete" : "response.completed",
    response: { ...response, ...end, output, usage: USAGE },
  } as never);
  res.end();
}

describe("a block's final text", () => {
  it.each([
    ["none of it", [] as string[]],
    ["part of it", ["Par"]],
    ["all of it", ["Partial ", "answer"]],
  ])("is shown whole when the provider streamed %s before handing it over", async (_name, deltas) => {
    await provider((res) => responsesMessage(res, { deltas, final: [{ type: "output_text", text: "Partial answer" }] }));

    const seen = await run(streamPi, OPENAI);

    expect(seen.error).toBeUndefined();
    expect(seen.text).toBe("Partial answer");
    expect(seen.result?.fullText).toBe("Partial answer");
    expect(seen.followUps).toEqual(["Partial answer"]);
  });

  it("is shown for reasoning handed over only as its summary", async () => {
    await provider((res) =>
      responsesMessage(res, { reasoning: "Weighing it.", deltas: ["Answer."], final: [{ type: "output_text", text: "Answer." }] }),
    );

    const seen = await run(streamPi, OPENAI);

    expect(seen.reasoning).toBe("Weighing it.");
    expect(seen.text).toBe("Answer.");
  });

  it("that differs from what streamed adds nothing to it", async () => {
    await provider((res) => responsesMessage(res, { deltas: ["Draft"], final: [{ type: "output_text", text: "Final" }] }));

    const seen = await run(streamPi, OPENAI);

    expect(seen.text).toBe("Draft");
  });
});

describe("a content filter ends the turn as the web's layer ends it", () => {
  const layers = [
    ["the AI SDK", streamWithProvider],
    ["Pi", streamPi],
  ] as const;

  async function both(target: typeof OPENAI | typeof GEMINI, answer: (res: ServerResponse) => void) {
    await provider(answer);
    const [web, desktop] = [await run(layers[0][1], target), await run(layers[1][1], target)];
    return { web, desktop };
  }

  it("for an OpenAI Responses refusal: its text shown, reported as content-filter, no follow-up", async () => {
    const { web, desktop } = await both(OPENAI, (res) =>
      responsesMessage(res, {
        deltas: ["I can't ", "help with that."],
        refusal: true,
        final: [{ type: "refusal", refusal: "I can't help with that." }],
      }),
    );

    expect(web).toMatchObject({ text: "I can't help with that.", finishes: ["content-filter"], followUps: [] });
    expect(desktop).toEqual(web);
  });

  it("for an OpenAI Responses answer cut off by the filter: the text so far, reported as content-filter", async () => {
    const { web, desktop } = await both(OPENAI, (res) =>
      responsesMessage(res, {
        deltas: ["Part of it"],
        final: [{ type: "output_text", text: "Part of it" }],
        end: { status: "incomplete", incomplete_details: { reason: "content_filter" } },
      }),
    );

    expect(web).toMatchObject({ text: "Part of it", finishes: ["content-filter"], followUps: [] });
    expect(desktop).toEqual(web);
  });

  it("for a Gemini prompt block: no answer and no failure, reported as content-filter", async () => {
    const { web, desktop } = await both(GEMINI, (res) => {
      sseHead(res);
      googleChunk(res, {
        promptFeedback: { blockReason: "PROHIBITED_CONTENT" },
        usageMetadata: { promptTokenCount: 10, totalTokenCount: 10 },
      });
      res.end();
    });

    expect(web).toMatchObject({ text: "", finishes: ["content-filter"], followUps: [] });
    expect(web.error).toBeUndefined();
    expect(desktop).toEqual(web);
  });
});
