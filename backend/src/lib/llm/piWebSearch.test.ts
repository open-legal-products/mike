/**
 * The provider's own web search on both model layers: the same scripted
 * provider stream (a loopback server speaking OpenAI Responses or Anthropic
 * Messages, with search items and citations) goes through the web's AI SDK
 * layer and the desktop's Pi layer, and what each reports (text, search
 * activity, sources, in order) and sends back on the turn's next step must
 * match. OpenRouter, which the web does not search with, and the requests
 * themselves are checked on Pi alone.
 */
import type { ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  anthropicAnswer,
  completionsAnswer,
  completionsChunk,
  namedEvent,
  sseHead,
  startLoopbackProvider,
  type LoopbackProvider,
  type LoopbackRequest,
} from "./__tests__/loopbackProvider";
import { okRunTools, TOOLS } from "./__tests__/mockLanguageModel";
import { completePiText, streamPi } from "./pi/index";
import { streamWithProvider } from "./providers";
import type { StreamChatParams, StreamChatResult, UserApiKeys } from "./types";

const servers: LoopbackProvider[] = [];
const realFetch = globalThis.fetch;

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

type Script = (res: ServerResponse, request: LoopbackRequest) => void;

/** A provider that answers the n-th request with the n-th script, in turn for each layer. */
async function provider(scripts: Script[]): Promise<LoopbackRequest[]> {
  let next = 0;
  const server = await startLoopbackProvider((request, res) => {
    const script = scripts[next++ % scripts.length];
    script(res, request);
  });
  servers.push(server);
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    return realFetch(`${server.url}${url.pathname}${url.search}`, init);
  });
  return server.requests;
}

/** What a turn showed, in order, with consecutive text merged. */
async function observe(
  run: (params: StreamChatParams) => Promise<StreamChatResult>,
  params: StreamChatParams,
): Promise<{ log: unknown[]; fullText: string }> {
  const log: unknown[] = [];
  const text = (delta: string) => {
    const last = log.at(-1);
    if (typeof last === "string") log[log.length - 1] = last + delta;
    else log.push(delta);
  };
  const result = await run({
    ...params,
    callbacks: {
      onContentDelta: text,
      onWebSearch: (event) => log.push(event),
      onToolCallStart: (call) => log.push({ toolCall: call.name }),
    },
  });
  return { log: JSON.parse(JSON.stringify(log)), fullText: result.fullText };
}

const turn = (model: string, apiKeys: UserApiKeys, extra: Partial<StreamChatParams> = {}): StreamChatParams => ({
  model,
  systemPrompt: "S",
  messages: [{ role: "user", content: "What does the UK AI act say?" }],
  apiKeys,
  reasoning: "none",
  tools: TOOLS,
  runTools: okRunTools,
  providerWebSearch: { maxSearches: 3 },
  ...extra,
});

// --- OpenAI Responses ------------------------------------------------------

const SEARCH_ITEM = { type: "web_search_call", id: "ws_1", status: "in_progress" };
const SEARCH_DONE = {
  ...SEARCH_ITEM,
  status: "completed",
  action: {
    type: "search",
    query: "uk ai act",
    sources: [
      { type: "url", url: "https://gov.test/a" },
      { type: "url", url: "https://gov.test/b" },
    ],
  },
};

function responsesCreated(res: ServerResponse) {
  namedEvent(res, {
    type: "response.created",
    response: { id: "resp_1", object: "response", created_at: 1, model: "gpt-6.1-sol", status: "in_progress", output: [] },
  } as never);
}

function responsesCompleted(res: ServerResponse, output: unknown[]) {
  namedEvent(res, {
    type: "response.completed",
    response: {
      id: "resp_1",
      object: "response",
      status: "completed",
      output,
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    },
  } as never);
  res.end();
}

function responsesMessage(res: ServerResponse, index: number, text: string, annotations: unknown[]) {
  const item = { type: "message", id: `msg_${index}`, role: "assistant", status: "in_progress", content: [] };
  namedEvent(res, { type: "response.output_item.added", output_index: index, item } as never);
  namedEvent(res, {
    type: "response.content_part.added",
    output_index: index,
    item_id: item.id,
    content_index: 0,
    part: { type: "output_text", text: "", annotations: [] },
  } as never);
  namedEvent(res, { type: "response.output_text.delta", output_index: index, item_id: item.id, content_index: 0, delta: text } as never);
  annotations.forEach((annotation, annotationIndex) =>
    namedEvent(res, {
      type: "response.output_text.annotation.added",
      output_index: index,
      item_id: item.id,
      content_index: 0,
      annotation_index: annotationIndex,
      annotation,
    } as never),
  );
  const done = { ...item, status: "completed", content: [{ type: "output_text", text, annotations }] };
  namedEvent(res, { type: "response.output_item.done", output_index: index, item: done } as never);
  return done;
}

/** Searches, says something with a citation, then calls read_document. */
const openAISearchThenCall: Script = (res) => {
  sseHead(res);
  responsesCreated(res);
  namedEvent(res, { type: "response.output_item.added", output_index: 0, item: SEARCH_ITEM } as never);
  namedEvent(res, { type: "response.web_search_call.searching", output_index: 0, item_id: "ws_1" } as never);
  namedEvent(res, { type: "response.output_item.done", output_index: 0, item: SEARCH_DONE } as never);
  const message = responsesMessage(res, 1, "The act is new. ", [
    { type: "url_citation", url: "https://gov.test/a", title: "A", start_index: 0, end_index: 5 },
  ]);
  const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "read_document", arguments: "", status: "in_progress" };
  namedEvent(res, { type: "response.output_item.added", output_index: 2, item: call } as never);
  const callDone = { ...call, arguments: '{"doc_id":"d1"}', status: "completed" };
  namedEvent(res, { type: "response.function_call_arguments.delta", output_index: 2, item_id: "fc_1", delta: callDone.arguments } as never);
  namedEvent(res, { type: "response.output_item.done", output_index: 2, item: callDone } as never);
  responsesCompleted(res, [SEARCH_DONE, message, callDone]);
};

/** No search ran: the answer's citations are its only sources. */
const openAICitesOnly: Script = (res) => {
  sseHead(res);
  responsesCreated(res);
  const message = responsesMessage(res, 0, "Cited.", [
    { type: "url_citation", url: "https://gov.test/c", title: "C", start_index: 0, end_index: 5 },
  ]);
  responsesCompleted(res, [message]);
};

/** A search the provider failed. */
const openAIFailedSearch: Script = (res) => {
  sseHead(res);
  responsesCreated(res);
  namedEvent(res, { type: "response.output_item.added", output_index: 0, item: SEARCH_ITEM } as never);
  const failed = { ...SEARCH_ITEM, status: "failed", action: { type: "search", query: "uk ai act" } };
  namedEvent(res, { type: "response.output_item.done", output_index: 0, item: failed } as never);
  const message = responsesMessage(res, 1, "Without the web.", []);
  responsesCompleted(res, [failed, message]);
};

const answerResponses: Script = (res) => {
  sseHead(res);
  responsesCreated(res);
  responsesCompleted(res, [responsesMessage(res, 0, "Done.", [])]);
};

// --- Anthropic Messages ----------------------------------------------------

const RESULTS = [
  { type: "web_search_result", url: "https://gov.test/a", title: "A", encrypted_content: "enc-a", page_age: "May 1, 2026" },
  { type: "web_search_result", url: "https://gov.test/b", title: "B", encrypted_content: "enc-b", page_age: null },
];

function anthropicStart(res: ServerResponse) {
  sseHead(res);
  namedEvent(res, {
    type: "message_start",
    message: { id: "msg_1", type: "message", role: "assistant", model: "claude", content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } },
  } as never);
}

function anthropicEnd(res: ServerResponse, stop: string) {
  namedEvent(res, {
    type: "message_delta",
    delta: { stop_reason: stop },
    usage: { output_tokens: 5, server_tool_use: { web_search_requests: 1 } },
  } as never);
  namedEvent(res, { type: "message_stop" } as never);
  res.end();
}

function anthropicText(res: ServerResponse, index: number, text: string, citations: unknown[] = []) {
  namedEvent(res, {
    type: "content_block_start",
    index,
    content_block: { type: "text", text: "", ...(citations.length ? { citations: [] } : {}) },
  } as never);
  for (const citation of citations) {
    namedEvent(res, { type: "content_block_delta", index, delta: { type: "citations_delta", citation } } as never);
  }
  namedEvent(res, { type: "content_block_delta", index, delta: { type: "text_delta", text } } as never);
  namedEvent(res, { type: "content_block_stop", index } as never);
}

function anthropicSearch(res: ServerResponse, index: number, id: string, query: string, content: unknown) {
  namedEvent(res, { type: "content_block_start", index, content_block: { type: "server_tool_use", id, name: "web_search", input: {} } } as never);
  namedEvent(res, { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify({ query }) } } as never);
  namedEvent(res, { type: "content_block_stop", index } as never);
  namedEvent(res, { type: "content_block_start", index: index + 1, content_block: { type: "web_search_tool_result", tool_use_id: id, content } } as never);
  namedEvent(res, { type: "content_block_stop", index: index + 1 } as never);
}

const CITATION = {
  type: "web_search_result_location",
  url: "https://gov.test/a",
  title: "A",
  encrypted_index: "idx",
  cited_text: "The act",
};

/** Says it will search, searches, answers with a citation, then calls read_document. */
const anthropicSearchThenCall: Script = (res) => {
  anthropicStart(res);
  anthropicText(res, 0, "Let me search. ");
  anthropicSearch(res, 1, "srvtoolu_1", "uk ai act", RESULTS);
  anthropicText(res, 3, "The act is new.", [CITATION]);
  namedEvent(res, { type: "content_block_start", index: 4, content_block: { type: "tool_use", id: "toolu_1", name: "read_document", input: {} } } as never);
  namedEvent(res, { type: "content_block_delta", index: 4, delta: { type: "input_json_delta", partial_json: '{"doc_id":"d1"}' } } as never);
  namedEvent(res, { type: "content_block_stop", index: 4 } as never);
  anthropicEnd(res, "tool_use");
};

/** A search that failed, and an answer whose citation is then its only source. */
const anthropicFailedSearch: Script = (res) => {
  anthropicStart(res);
  anthropicSearch(res, 0, "srvtoolu_2", "uk ai act", { type: "web_search_tool_result_error", error_code: "max_uses_exceeded" });
  anthropicText(res, 2, "Answered anyway.", [CITATION]);
  anthropicEnd(res, "end_turn");
};

const answerAnthropic: Script = (res) => anthropicAnswer(res, "Done.");

const OPENAI = { openai: "sk-openai-123456" };
const CLAUDE = { claude: "sk-ant-123456" };
const OPENROUTER = { openrouter: "or-key-123456" };

/** Each layer runs the turn against its own copy of the provider's script. */
async function bothLayers(model: string, keys: UserApiKeys, scripts: Script[], extra?: Partial<StreamChatParams>) {
  const requests = await provider(scripts);
  const web = await observe(streamWithProvider, turn(model, keys, extra));
  const webRequests = requests.splice(0);
  const pi = await observe(streamPi, turn(model, keys, extra));
  return { web, pi, webRequests, piRequests: requests };
}

/** The request fields a provider's search lives in. */
const searchTools = (request: LoopbackRequest) =>
  ((request.body.tools as Array<Record<string, unknown>> | undefined) ?? []).filter((tool) => tool.type !== "function" && !("input_schema" in tool));

describe("OpenAI's web search on both layers", () => {
  it("reports the search, its sources and the answer the same way", async () => {
    const { web, pi } = await bothLayers("gpt-6.1-sol", OPENAI, [openAISearchThenCall, answerResponses]);

    expect(pi).toEqual(web);
    expect(pi.log).toEqual([
      { kind: "search_started", id: "ws_1" },
      {
        kind: "search_finished",
        id: "ws_1",
        query: "uk ai act",
        results: [{ url: "https://gov.test/a" }, { url: "https://gov.test/b" }],
        failed: false,
      },
      { kind: "cited_source", source: { url: "https://gov.test/a" } },
      { kind: "cited_source", source: { url: "https://gov.test/b" } },
      "The act is new. ",
      { toolCall: "read_document" },
      "Done.",
    ]);
  });

  it("asks for the search the way the web does, and sends the search back on the next step", async () => {
    const { webRequests, piRequests } = await bothLayers("gpt-6.1-sol", OPENAI, [openAISearchThenCall, answerResponses], {
      reasoning: "medium",
    });

    expect(piRequests).toHaveLength(2);
    for (const index of [0, 1]) {
      expect(searchTools(piRequests[index])).toEqual(searchTools(webRequests[index]));
      expect(piRequests[index].body.include).toEqual(webRequests[index].body.include);
    }
    expect(searchTools(piRequests[0])).toEqual([{ type: "web_search" }]);
    expect(piRequests[0].body.include).toEqual(["web_search_call.action.sources", "reasoning.encrypted_content"]);
    expect(piRequests[0].body.store).toBe(false);
    // Pi declares the function tools in an additional_tools item; the
    // items are otherwise compared by kind, in order.
    const replayed = (request: LoopbackRequest) =>
      (request.body.input as Array<Record<string, unknown>>)
        .filter((item) => item.type !== "additional_tools")
        .map((item) =>
          item.type === "web_search_call" ? item : item.role === "assistant" ? "assistant" : (item.type ?? item.role),
        );
    expect(replayed(piRequests[1])).toEqual(replayed(webRequests[1]));
    expect(replayed(piRequests[1])).toContainEqual({
      type: "web_search_call",
      id: "ws_1",
      status: "completed",
      action: SEARCH_DONE.action,
    });
    expect(JSON.stringify(piRequests[1].body)).not.toContain("mike-provider-search-item");
  });

  it("sends a stored search back by reference where retention is allowed", async () => {
    vi.stubEnv("LLM_PROVIDER_DATA_RETENTION", "allow");
    const { webRequests, piRequests } = await bothLayers("gpt-6.1-sol", OPENAI, [openAISearchThenCall, answerResponses]);

    const references = (request: LoopbackRequest) =>
      (request.body.input as Array<Record<string, unknown>>).filter((item) => item.type === "item_reference" || item.type === "web_search_call");
    expect(references(piRequests[1])).toEqual([{ type: "item_reference", id: "ws_1" }]);
    expect(references(webRequests[1])).toContainEqual({ type: "item_reference", id: "ws_1" });
  });

  it("counts the answer's citations as sources when no search reported any", async () => {
    const { web, pi } = await bothLayers("gpt-6.1-sol", OPENAI, [openAICitesOnly]);

    expect(pi).toEqual(web);
    expect(pi.log).toEqual(["Cited.", { kind: "cited_source", source: { url: "https://gov.test/c", title: "C" } }]);
  });

  it("reports a failed search and carries on", async () => {
    const { web, pi } = await bothLayers("gpt-6.1-sol", OPENAI, [openAIFailedSearch]);

    expect(pi).toEqual(web);
    expect(pi.log).toEqual([
      { kind: "search_started", id: "ws_1" },
      { kind: "search_finished", id: "ws_1", results: [], failed: true },
      "Without the web.",
    ]);
  });
});

describe("Anthropic's web search on both layers", () => {
  it("reports the search, its results and the answer the same way", async () => {
    const { web, pi } = await bothLayers("claude-sonnet-5-5", CLAUDE, [anthropicSearchThenCall, answerAnthropic]);

    expect(pi).toEqual(web);
    expect(pi.log).toEqual([
      "Let me search. ",
      { kind: "search_started", id: "srvtoolu_1", query: "uk ai act" },
      {
        kind: "search_finished",
        id: "srvtoolu_1",
        query: "uk ai act",
        results: [
          { url: "https://gov.test/a", title: "A" },
          { url: "https://gov.test/b", title: "B" },
        ],
        failed: false,
      },
      "The act is new.",
      { toolCall: "read_document" },
      "Done.",
    ]);
  });

  it("asks for the search with the turn's limit and sends its blocks back intact", async () => {
    const { webRequests, piRequests } = await bothLayers("claude-sonnet-5-5", CLAUDE, [anthropicSearchThenCall, answerAnthropic]);

    expect(searchTools(piRequests[0])).toEqual([{ type: "web_search_20250305", name: "web_search", max_uses: 3 }]);
    expect(searchTools(piRequests[0])).toEqual(searchTools(webRequests[0]));
    expect(searchTools(piRequests[1])).toEqual(searchTools(webRequests[1]));
    const assistant = (request: LoopbackRequest) =>
      (request.body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>)
        .filter((message) => message.role === "assistant")
        .map((message) => message.content.map(({ cache_control: _cache, ...block }) => block));
    expect(assistant(piRequests[1])).toEqual(assistant(webRequests[1]));
    expect(assistant(piRequests[1])).toEqual([
      [
        { type: "text", text: "Let me search. " },
        { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "uk ai act" } },
        { type: "web_search_tool_result", tool_use_id: "srvtoolu_1", content: RESULTS },
        { type: "text", text: "The act is new.", citations: [CITATION] },
        { type: "tool_use", id: "toolu_1", name: "read_document", input: { doc_id: "d1" } },
      ],
    ]);
  });

  it("reports a failed search, then the answer's citation as its source", async () => {
    const { web, pi } = await bothLayers("claude-sonnet-5-5", CLAUDE, [anthropicFailedSearch]);

    expect(pi).toEqual(web);
    expect(pi.log).toEqual([
      { kind: "search_started", id: "srvtoolu_2", query: "uk ai act" },
      { kind: "search_finished", id: "srvtoolu_2", query: "uk ai act", results: [], failed: true },
      "Answered anyway.",
      { kind: "cited_source", source: { url: "https://gov.test/a", title: "A" } },
    ]);
  });

  it("defines the search in the follow-up step only once the turn has searched", async () => {
    const followUp = () => ({ tool: "read_document", instruction: "Record the sources." });
    const { webRequests, piRequests } = await bothLayers("claude-sonnet-5-5", CLAUDE, [anthropicFailedSearch, answerAnthropic], { followUp });

    expect(piRequests).toHaveLength(2);
    expect(searchTools(piRequests[1])).toEqual(searchTools(webRequests[1]));
    expect(searchTools(piRequests[1])).toHaveLength(1);
  });
});

describe("web search off", () => {
  it.each([
    ["gpt-6.1-sol", OPENAI, answerResponses],
    ["claude-sonnet-5-5", CLAUDE, answerAnthropic],
    ["openrouter/openai/gpt-6.1-sol", OPENROUTER, ((res) => completionsAnswer(res, "Done.")) as Script],
  ] as const)("%s: no search tool and no search include", async (model, keys, script) => {
    const requests = await provider([script]);

    await streamPi(turn(model, keys, { providerWebSearch: null }));

    expect(searchTools(requests[0])).toEqual([]);
    expect(JSON.stringify(requests[0].body)).not.toMatch(/web_search/);
  });

  it.each([
    ["gpt-6.1-sol", OPENAI, answerResponses],
    ["claude-sonnet-5-5", CLAUDE, answerAnthropic],
    ["openrouter/openai/gpt-6.1-sol", OPENROUTER, ((res) => completionsAnswer(res, "Done.")) as Script],
  ] as const)("%s: a one-shot completion never gets the search tool", async (model, keys, script) => {
    const requests = await provider([script]);

    await completePiText({ model, user: "Title this.", apiKeys: keys });

    expect(JSON.stringify(requests[0].body)).not.toMatch(/web_search/);
  });

  it.each([
    ["gemini-3.8-flash", { gemini: "g-key-123456" }],
    ["mistral-large-4", { mistral: "m-key-123456" }],
    ["xai/grok-4.3", { xai: "x-key-123456" }],
    ["azure/gpt-6.1-sol", { azure: "az-key-123456", providerSettings: { azure: { endpoint: "contoso" } } }],
  ] as const)("%s has no provider search: the turn asks for none", async (model, keys) => {
    const requests = await provider([(res) => res.end()]);

    await streamPi(turn(model, keys)).catch(() => undefined);

    expect(JSON.stringify(requests[0].body)).not.toMatch(/web_search/);
  });
});

describe("OpenRouter's web search on Pi", () => {
  const annotated: Script = (res) => {
    sseHead(res);
    const chunk = (delta: Record<string, unknown>, finish: string | null = null, extra = {}) => ({
      id: "gen-1",
      object: "chat.completion.chunk",
      model: "openai/gpt-6.1-sol",
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...extra,
    });
    completionsChunk(res, chunk({ role: "assistant", content: "The act is new." }));
    completionsChunk(
      res,
      chunk({
        annotations: [
          { type: "url_citation", url_citation: { url: "https://gov.test/a", title: "A", content: "x", start_index: 0, end_index: 3 } },
          { type: "url_citation", url_citation: { url: "https://gov.test/b", title: "B", start_index: 4, end_index: 8 } },
          { type: "url_citation", url_citation: { url: "https://gov.test/a", title: "A" } },
        ],
      }),
    );
    completionsChunk(
      res,
      chunk({}, "stop", {
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, server_tool_use_details: { web_search_requests: 1 } },
      }),
    );
    completionsChunk(res, "[DONE]");
    res.end();
  };

  it("asks for OpenRouter's server tool with the turn's limit", async () => {
    const requests = await provider([annotated]);

    await streamPi(turn("openrouter/openai/gpt-6.1-sol", OPENROUTER));

    const tools = requests[0].body.tools as Array<Record<string, unknown>>;
    expect(tools.map((tool) => tool.type)).toEqual(["function", "openrouter:web_search"]);
    expect(tools[1]).toEqual({ type: "openrouter:web_search", parameters: { max_uses: 3 } });
    // The no-retention routing still applies.
    expect(requests[0].body.provider).toEqual({ data_collection: "deny" });
  });

  it("reports a cited answer as one search with the sources it cited", async () => {
    await provider([annotated]);

    const { log } = await observe(streamPi, turn("openrouter/openai/gpt-6.1-sol", OPENROUTER));

    expect(log).toEqual([
      "The act is new.",
      { kind: "search_started", id: expect.stringMatching(/^openrouter-search-/) },
      {
        kind: "search_finished",
        id: (log[1] as { id: string }).id,
        results: [
          { url: "https://gov.test/a", title: "A" },
          { url: "https://gov.test/b", title: "B" },
        ],
        failed: false,
      },
    ]);
  });

  it("reports no search when the answer cites nothing", async () => {
    await provider([(res) => completionsAnswer(res, "Plain.")]);

    const { log } = await observe(streamPi, turn("openrouter/openai/gpt-6.1-sol", OPENROUTER));

    expect(log).toEqual(["Plain."]);
  });
});

describe("a refused search on Pi", () => {
  it("runs the turn again without it, once, and says search was unavailable", async () => {
    vi.stubEnv("MIKE_DESKTOP_BACKEND", "1");
    const refuse: Script = (res) => {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "web search is not enabled for this organization" } }));
    };
    const requests = await provider([refuse, answerAnthropic]);
    const events: unknown[] = [];

    const result = await streamWithProvider({
      ...turn("claude-sonnet-5-5", CLAUDE),
      callbacks: { onWebSearch: (event) => events.push(event) },
    });

    expect(result.fullText).toBe("Done.");
    expect(events).toEqual([{ kind: "unavailable" }]);
    expect(searchTools(requests[0])).toHaveLength(1);
    expect(searchTools(requests[1])).toEqual([]);
  });
});
