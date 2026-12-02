import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { replyWithText } from "../../e2e/pi-response-fixture.mjs";
import { openPiRuntime, PiInputError } from "./runtime.mjs";

async function workspace(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "Mike Pi test "));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function localEndpoint(t, handler) {
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    handler(req, JSON.parse(Buffer.concat(chunks)), res);
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return `http://127.0.0.1:${server.address().port}/v1`;
}

async function untilIdle(runtime) {
  const end = Date.now() + 12_000;
  do {
    const state = await runtime.state();
    if (!state.busy) return state;
    await delay(15);
  } while (Date.now() < end);
  assert.fail("Pi did not settle the submitted turn");
}

test("a closed mid-turn session resumes after the key is reentered, keeping a single input", { timeout: 20_000 }, async (t) => {
  const dir = await workspace(t);
  const firstRequest = Promise.withResolvers();
  const requests = [];
  const endpoint = await localEndpoint(t, (req, body, res) => {
    requests.push({ path: req.url, auth: req.headers.authorization, body });
    if (requests.length === 1) firstRequest.resolve(); // Hold until the app quits.
    else replyWithText(res, "The recorded answer");
  });
  const env = { MIKE_PI_BASE_URL: endpoint, OPENAI_API_KEY: "sk-cloud-key-must-stay-at-openai" };
  let runtime = await openPiRuntime(dir, env);
  t.after(() => runtime.close());
  const key = "sk-test-session-only";
  const initial = await runtime.state();
  const input = { chatId: initial.chatId, requestId: randomUUID(), text: "What did the agreement say?" };
  assert.equal(initial.ready, false);
  assert.equal(initial.keyEnv, "MIKE_PI_API_KEY");
  await assert.rejects(runtime.send(input), PiInputError);
  await runtime.setKey(key);
  await assert.rejects(runtime.send({ ...input, text: "  " }), PiInputError);
  assert.equal((await runtime.send(input)).busy, true);
  await firstRequest.promise;
  await assert.rejects(runtime.send({ chatId: input.chatId, text: "distinct", requestId: randomUUID() }), /current reply/);
  assert.equal((await runtime.send(input)).messages.length, 1);
  await runtime.close();

  runtime = await openPiRuntime(dir, env);
  const paused = await runtime.state();
  assert.deepEqual(paused.messages, [{ role: "user", text: input.text }]);
  assert.equal(paused.ready, false);
  assert.match(paused.notice, /resume/);
  await runtime.setKey(key);
  const complete = await untilIdle(runtime);
  assert.deepEqual(complete.messages, [...paused.messages, { role: "assistant", text: "The recorded answer" }]);
  assert.equal(complete.notice, null);
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.equal(request.path, "/v1/responses");
    assert.equal(request.auth, `Bearer ${key}`);
    assert.equal(request.body.model, "gpt-4o-mini");
    assert.ok(JSON.stringify(request.body.input).includes(input.text));
  }
  await runtime.close();
  runtime = await openPiRuntime(dir, { ...env, MIKE_PI_API_KEY: key });
  assert.deepEqual((await runtime.send(input)).messages, complete.messages);
  assert.equal(requests.length, 2);
  await runtime.send({ chatId: input.chatId, text: "Summarize your answer.", requestId: randomUUID() });
  await untilIdle(runtime);
  assert.ok(JSON.stringify(requests[2].body.input).includes("The recorded answer"));
});

test("provider rejection stays actionable after reopen and never journals the rejected key", async (t) => {
  const dir = await workspace(t);
  const key = "sk-provider-rejection-test";
  const endpoint = await localEndpoint(t, (_req, _body, res) => {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: `Incorrect API key provided: ${key}` } }));
  });
  const runtime = await openPiRuntime(dir, { MIKE_PI_API_KEY: key, MIKE_PI_BASE_URL: endpoint });
  try {
    await runtime.send({ chatId: (await runtime.state()).chatId, requestId: randomUUID(), text: "Hello" });
    const result = await untilIdle(runtime);
    assert.match(result.notice, /API key/);
    assert.deepEqual(result.messages, [{ role: "user", text: "Hello" }]);
    assert.ok(!JSON.stringify(result).includes(key));
  } finally {
    await runtime.close();
  }
  const location = path.join(dir, "pi");
  for (const name of await readdir(location)) {
    assert.ok(!(await readFile(path.join(location, name), "utf8")).includes(key), name);
  }
  const reopened = await openPiRuntime(dir, {});
  try {
    assert.match((await reopened.state()).notice, /API key/);
  } finally {
    await reopened.close();
  }
});

test("unsupported configuration disables sending without hiding saved history", async (t) => {
  const dir = await workspace(t);
  for (const env of [{ MIKE_PI_MODEL: "unknown" }, { MIKE_PI_BASE_URL: "http://example.com/v1" }]) {
    const runtime = await openPiRuntime(dir, { ...env, OPENAI_API_KEY: "sk-unused" });
    try {
      const state = await runtime.state();
      assert.equal(state.ready, false);
      assert.ok(state.notice);
      await assert.rejects(runtime.send({ requestId: randomUUID(), text: "Hi" }), PiInputError);
    } finally {
      await runtime.close();
    }
  }
});

test("new matters have separate model context, titles and a durable selected chat", async (t) => {
  const dir = await workspace(t);
  const requests = [];
  const endpoint = await localEndpoint(t, (_req, body, res) => {
    requests.push(JSON.stringify(body.input));
    replyWithText(res, "Acknowledged " + requests.length);
  });
  const env = { MIKE_PI_API_KEY: "sk-local-fixture", MIKE_PI_BASE_URL: endpoint };
  let runtime = await openPiRuntime(dir, env);
  t.after(() => runtime.close());
  const first = await runtime.state();
  const requestId = randomUUID();
  await runtime.send({ chatId: first.chatId, requestId, text: "Restricted matter A" });
  await untilIdle(runtime);
  const second = await runtime.newChat();
  assert.notEqual(first.chatId, second.chatId);
  assert.deepEqual(second.messages, []);
  await assert.rejects(runtime.send({ chatId: first.chatId, requestId, text: "Restricted matter A" }), /original chat/);
  await assert.rejects(runtime.selectChat(-1), PiInputError);
  // Request IDs are scoped to the conversation. Reusing this ID for a new
  // chat must neither replay the other chat's input nor return its answer.
  await runtime.send({ chatId: second.chatId, requestId, text: "Independent matter B" });
  const secondDone = await untilIdle(runtime);
  assert.deepEqual(secondDone.chats, [
    { id: second.chatId, title: "Independent matter B" },
    { id: first.chatId, title: "Restricted matter A" },
  ]);
  assert.ok(!requests[1].includes("Restricted matter A"));
  assert.ok(!requests[1].includes("Acknowledged 1"));
  await runtime.close();
  runtime = await openPiRuntime(dir, env);
  assert.deepEqual(await runtime.state(), secondDone);
  const returned = await runtime.selectChat(first.chatId);
  assert.deepEqual(returned.messages.map((message) => message.text), ["Restricted matter A", "Acknowledged 1"]);
  assert.equal(requests.length, 2);
});

test("switching provider destinations pauses pending work until the original destination returns", { timeout: 20_000 }, async (t) => {
  let started;
  let hold;
  const destinations = [];
  const fixture = await localEndpoint(t, (_req, _body, res) => {
    started.resolve();
    if (!hold) replyWithText(res, "Recovered at the original endpoint");
  });
  // Capture the URL pi-ai actually picked, but deliver every request to the
  // loopback fixture, including the ones addressed to the public provider.
  const fetchLocal = globalThis.fetch.bind(globalThis);
  t.mock.method(globalThis, "fetch", (input, options) => {
    destinations.push(typeof input === "string" ? input : input.toString());
    return fetchLocal(fixture + "/responses", options);
  });
  const cloud = { OPENAI_API_KEY: "sk-cloud-fixture" };
  const local = { MIKE_PI_API_KEY: "sk-private-fixture", MIKE_PI_BASE_URL: fixture };
  for (const [original, changed] of [[local, cloud], [cloud, local]]) {
    const dir = await workspace(t);
    const startingCount = destinations.length;
    started = Promise.withResolvers();
    hold = true;
    let runtime = await openPiRuntime(dir, original);
    try {
      const { chatId } = await runtime.state();
      const input = { chatId, requestId: randomUUID(), text: "Keep this at its original destination" };
      await runtime.send(input);
      await started.promise;
      await runtime.close();

      runtime = await openPiRuntime(dir, changed);
      const blocked = await runtime.state();
      assert.deepEqual(blocked.messages.map((m) => m.text), [input.text]);
      assert.equal(blocked.ready, false);
      assert.match(blocked.notice, /restart Mike to resume/);
      assert.equal((await runtime.setKey("sk-changed-endpoint")).ready, false);
      const other = await runtime.newChat();
      await assert.rejects(runtime.send({ ...input, chatId: other.chatId }), /restart Mike to resume/);
      await runtime.selectChat(chatId);
      await runtime.close();
      assert.equal(destinations.length, startingCount + 1);

      hold = false;
      runtime = await openPiRuntime(dir, original);
      const completed = await untilIdle(runtime);
      assert.deepEqual(completed.messages.map((m) => m.text), [input.text, "Recovered at the original endpoint"]);
      const expected = (original.MIKE_PI_BASE_URL || "https://api.openai.com/v1") + "/responses";
      assert.deepEqual(destinations.slice(startingCount), [expected, expected]);
    } finally {
      await runtime.close();
    }
  }
});
