/**
 * Run by pi.noAiSdk.test.ts in a fresh Node process (through tsx): one chat
 * turn and one one-shot completion through providers.ts in desktop mode,
 * then a JSON report, written to FIXTURE_REPORT, of every module that was
 * resolved. With
 * FIXTURE_LOAD_AI_SDK=1 it imports the AI SDK itself before reporting, the
 * control showing that the report would list it.
 */
import { writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import http from "node:http";
import type { AddressInfo } from "node:net";

const resolved = new Set<string>();
registerHooks({
  resolve(specifier, context, nextResolve) {
    const result = nextResolve(specifier, context);
    resolved.add(result.url);
    return result;
  },
});

async function main() {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = (delta: object, finish: string | null) =>
        `data: ${JSON.stringify({ id: "c", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      res.end(`${chunk({ content: "ok" }, null)}${chunk({}, "stop")}data: [DONE]\n\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  process.env.OLLAMA_BASE_URL = `http://127.0.0.1:${port}/v1`;

  const { completeWithProvider, streamWithProvider } = await import("../providers.js");
  const streamed = await streamWithProvider({
    model: "ollama/qwen3.6",
    systemPrompt: "S",
    messages: [{ role: "user", content: "hi" }],
  });
  const completed = await completeWithProvider({ model: "ollama/qwen3.6", user: "hi" });
  server.close();
  if (process.env.FIXTURE_LOAD_AI_SDK === "1") await import("ai");

  writeFileSync(
    process.env.FIXTURE_REPORT!,
    JSON.stringify({ streamed: streamed.fullText, completed, resolved: [...resolved] }),
  );
}

main().then(
  () => process.exit(0),
  (error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
    process.exit(1);
  },
);
