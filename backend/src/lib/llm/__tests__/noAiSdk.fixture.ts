/**
 * Run by pi.noAiSdk.test.ts in a fresh Node process (through tsx): loads the
 * backend's app, then chat turns on Ollama (with a tool call), OpenAI and
 * Anthropic, and one one-shot completion, through providers.ts, then a JSON
 * report, written to FIXTURE_REPORT, of every module that was resolved.
 * FIXTURE_BLOCK_AI_SDK=1 makes resolving any AI SDK package throw, as it
 * would in the desktop app, which ships without them; blocked attempts are
 * reported too, so a caught failure still shows. FIXTURE_LOAD_AI_SDK=1
 * imports the AI SDK itself before reporting, the control showing that the
 * block works.
 */
import { writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import http from "node:http";
import type { AddressInfo } from "node:net";

const AI_SDK = /\/node_modules\/(?:ai|@ai-sdk\/[^/]+|@openrouter\/ai-sdk-provider)\//;
const block = process.env.FIXTURE_BLOCK_AI_SDK === "1";
const resolved = new Set<string>();
const blocked: string[] = [];
registerHooks({
  resolve(specifier, context, nextResolve) {
    const result = nextResolve(specifier, context);
    if (block && AI_SDK.test(result.url)) {
      blocked.push(specifier);
      throw Object.assign(new Error(`Cannot find package '${specifier}'`), {
        code: "ERR_MODULE_NOT_FOUND",
      });
    }
    resolved.add(result.url);
    return result;
  },
});

function sse(res: http.ServerResponse, events: string[]) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(events.join(""));
}

/** Answers each wire format the fixture's targets speak, by path. */
function answer(url: string, body: Record<string, unknown>, res: http.ServerResponse) {
  const data = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
  const named = (value: { type: string }) => `event: ${value.type}\n${data(value)}`;
  if (url.endsWith("/responses")) {
    const response = { id: "r1", model: "gpt-6.1-sol", created_at: 0 };
    const item = { type: "message", id: "m1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] };
    return sse(res, [
      named({ type: "response.created", response: { ...response, status: "in_progress", output: [] } } as never),
      named({ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } } as never),
      named({ type: "response.output_text.delta", output_index: 0, item_id: "m1", content_index: 0, delta: "ok" } as never),
      named({ type: "response.output_item.done", output_index: 0, item } as never),
      named({ type: "response.completed", response: { ...response, status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } } as never),
    ]);
  }
  if (url.includes("/messages")) {
    return sse(res, [
      named({ type: "message_start", message: { id: "m1", type: "message", role: "assistant", model: "claude", content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } } as never),
      named({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } as never),
      named({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } } as never),
      named({ type: "content_block_stop", index: 0 } as never),
      named({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } } as never),
      named({ type: "message_stop" } as never),
    ]);
  }
  if (!body.stream) {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(
      JSON.stringify({
        id: "c",
        object: "chat.completion",
        created: 0,
        model: "qwen3.6",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      }),
    );
  }
  const chunk = (delta: object, finish: string | null) =>
    data({ id: "c", object: "chat.completion.chunk", created: 0, model: "qwen3.6", choices: [{ index: 0, delta, finish_reason: finish }] });
  const answered = (body.messages as Array<{ role: string }> | undefined)?.some((m) => m.role === "tool");
  if (body.tools && !answered) {
    return sse(res, [
      chunk({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read_document", arguments: '{"doc_id":"d"}' } }] }, null),
      chunk({}, "tool_calls"),
      "data: [DONE]\n\n",
    ]);
  }
  return sse(res, [chunk({ content: "ok" }, null), chunk({}, "stop"), "data: [DONE]\n\n"]);
}

async function main() {
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (part) => (raw += part));
    req.on("end", () => answer(req.url ?? "", JSON.parse(raw || "{}") as Record<string, unknown>, res));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${port}`;
  process.env.OLLAMA_BASE_URL = `${origin}/v1`;
  process.env.OPENAI_BASE_URL = `${origin}/v1`;
  process.env.ANTHROPIC_BASE_URL = `${origin}/v1`;

  await import("../../../app.js");
  const { completeWithProvider, streamWithProvider } = await import("../providers.js");
  const turn = (model: string) => ({
    model,
    systemPrompt: "S",
    messages: [{ role: "user" as const, content: "hi" }],
    apiKeys: { openai: "sk-fixture", claude: "sk-ant-fixture" },
  });
  const ran: string[] = [];
  const tools = await streamWithProvider({
    ...turn("ollama/qwen3.6"),
    tools: [{ type: "function", function: { name: "read_document", description: "d", parameters: { type: "object", properties: { doc_id: { type: "string" } } } } }],
    runTools: async (calls) => {
      ran.push(...calls.map((call) => call.name));
      return calls.map((call) => ({ tool_use_id: call.id, content: "text" }));
    },
  });
  const openai = await streamWithProvider(turn("gpt-6.1-sol"));
  const claude = await streamWithProvider(turn("claude-sonnet-5-5"));
  const completed = await completeWithProvider({ model: "ollama/qwen3.6", user: "hi" });
  server.close();
  if (process.env.FIXTURE_LOAD_AI_SDK === "1") await import("ai");

  writeFileSync(
    process.env.FIXTURE_REPORT!,
    JSON.stringify({
      streamed: [tools.fullText, openai.fullText, claude.fullText].join(","),
      ran,
      completed,
      resolved: [...resolved],
      blocked,
    }),
  );
}

main().then(
  () => process.exit(0),
  (error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
    process.exit(1);
  },
);
