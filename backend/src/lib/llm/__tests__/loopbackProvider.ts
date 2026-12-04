/**
 * A model provider on 127.0.0.1 for tests that need the real wire: each
 * request is recorded (method, path, headers, parsed body) and answered by
 * the test's handler. Helpers write the three streaming formats the desktop
 * model layer speaks.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";

export type LoopbackRequest = {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
};

export type LoopbackHandler = (
  request: LoopbackRequest,
  response: http.ServerResponse,
) => void | Promise<void>;

export type LoopbackProvider = {
  url: string;
  requests: LoopbackRequest[];
  close(): Promise<void>;
};

export async function startLoopbackProvider(handler: LoopbackHandler): Promise<LoopbackProvider> {
  const requests: LoopbackRequest[] = [];
  const sockets = new Set<import("node:net").Socket>();
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      body = {};
    }
    const request = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body };
    requests.push(request);
    try {
      await handler(request, res);
    } catch (error) {
      if (!res.headersSent) res.writeHead(599);
      res.end(String(error));
    }
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

export function sseHead(res: http.ServerResponse): void {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
}

/** One Chat Completions stream chunk (or "[DONE]"). */
export function completionsChunk(res: http.ServerResponse, chunk: unknown): void {
  res.write(`data: ${typeof chunk === "string" ? chunk : JSON.stringify(chunk)}\n\n`);
}

/** One OpenAI Responses or Anthropic Messages event. */
export function namedEvent(res: http.ServerResponse, event: { type: string }): void {
  res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}

/** A complete Chat Completions answer: optional reasoning, then text. */
export function completionsAnswer(
  res: http.ServerResponse,
  text: string,
  options: { reasoning?: string; usage?: Record<string, unknown> } = {},
): void {
  sseHead(res);
  const choice = (delta: Record<string, unknown>, finish: string | null = null) => ({
    id: "chatcmpl-1",
    object: "chat.completion.chunk",
    model: "m",
    choices: [{ index: 0, delta, finish_reason: finish }],
  });
  if (options.reasoning) completionsChunk(res, choice({ reasoning_content: options.reasoning }));
  completionsChunk(res, choice({ role: "assistant", content: text }));
  completionsChunk(res, {
    ...choice({}, "stop"),
    usage: options.usage ?? { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  });
  completionsChunk(res, "[DONE]");
  res.end();
}

/** A complete OpenAI Responses answer with one text message. */
export function responsesAnswer(res: http.ServerResponse, text: string): void {
  sseHead(res);
  const item = { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] };
  namedEvent(res, { type: "response.created", response: { id: "resp_1", status: "in_progress", output: [] } } as never);
  namedEvent(res, { type: "response.output_item.added", output_index: 0, item } as never);
  namedEvent(res, {
    type: "response.output_text.delta",
    output_index: 0,
    item_id: "msg_1",
    content_index: 0,
    delta: text,
  } as never);
  const done = { ...item, status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
  namedEvent(res, { type: "response.output_item.done", output_index: 0, item: done } as never);
  namedEvent(res, {
    type: "response.completed",
    response: {
      id: "resp_1",
      status: "completed",
      output: [done],
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    },
  } as never);
  res.end();
}

/** A complete Anthropic Messages answer with one text block. */
export function anthropicAnswer(res: http.ServerResponse, text: string, model = "claude"): void {
  sseHead(res);
  namedEvent(res, {
    type: "message_start",
    message: {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model,
      content: [],
      stop_reason: null,
      usage: { input_tokens: 10, output_tokens: 0 },
    },
  } as never);
  namedEvent(res, { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } as never);
  namedEvent(res, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } as never);
  namedEvent(res, { type: "content_block_stop", index: 0 } as never);
  namedEvent(res, { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } } as never);
  namedEvent(res, { type: "message_stop" } as never);
  res.end();
}
