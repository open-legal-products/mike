// The HTTP side of test-pg-direct-api.mjs: clients that act as one person
// each, a record of every answer that can be compared between two runs, and a
// model provider that never leaves this machine.

import { createHash, createHmac } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { BACKEND } from "./pg-direct-app.mjs";

export const WEB_ORIGIN = "http://localhost:3000";

// --- Routes ------------------------------------------------------------------

/** Every route the backend registers, read from its sources, in order. */
export function registeredRoutes() {
  const app = readFileSync(path.join(BACKEND, "src/app.ts"), "utf8");
  const mounts = new Map();
  for (const [, at, router] of app.matchAll(/app\.use\("(\/[^"]*)", (\w+Router)\)/g)) mounts.set(router, at);
  const routes = [];
  const root = path.join(BACKEND, "src/modules");
  const files = readdirSync(root, { recursive: true }).filter((file) => file.endsWith(".routes.ts") && !file.includes("__tests__"));
  for (const file of files) {
    const source = readFileSync(path.join(root, file), "utf8");
    const module = file.split(path.sep)[0];
    for (const [, router, method, quoted] of source.matchAll(/(\w*[rR]outer)\s*\.\s*(get|post|put|patch|delete)\(\s*(?:\[[^\]]*\]|["`]([^"`]*)["`]|path)/g)) {
      // The memory routes are installed on two routers, the Google Workspace
      // ones for two providers.
      const owners = router === "router" ? ["userMemoryRouter", "projectMemoryRouter"] : [router];
      const local = quoted ?? "${path}";
      const variants = local.includes("${path}")
        ? ["gmail", "google-calendar"].map((provider) => local.replace("${path}", `/integrations/${provider}`))
        : local.includes("${provider}")
          ? ["google-drive", "gmail", "google-calendar"].map((provider) => local.replace("${provider}", provider))
          : [local];
      for (const owner of owners) {
        // A project's memory is edited, never wiped.
        if (owner === "projectMemoryRouter" && method === "delete") continue;
        for (const variant of variants) {
          routes.push({ module, method: method.toUpperCase(), path: `${mounts.get(owner)}${variant === "/" ? "" : variant}` });
        }
      }
    }
  }
  // Registered on the application itself.
  routes.push({ module: "downloads", method: "PUT", path: "/download/signed/:token" });
  for (const path of ["/health", "/manifest-signing-key"]) routes.push({ module: "app", method: "GET", path });
  // As Express does: a fixed segment before a parameter in the same place.
  const rank = (route) => route.path.split("/").map((part) => (part.startsWith(":") ? "1" : "0")).join("");
  return routes
    .map((route) => ({ ...route, pattern: new RegExp(`^${route.path.replace(/:\w+/g, "[^/]+")}/?$`) }))
    .sort((a, b) => rank(a).localeCompare(rank(b)));
}

// --- Recording ---------------------------------------------------------------

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const TIME = /\d{4}-\d{2}-\d{2}T\d{2}(?::|%3A)\d{2}(?::|%3A)\d{2}(?:\.\d+)?(Z|(?:[+-]|%2B)\d{2}(?::|%3A)\d{2})?/g;

/**
 * What differs between any two runs, and nothing else: ids become their order
 * of first appearance, a time keeps only how its zone is written, tokens and
 * this run's ports go.
 */
export class Recorder {
  entries = [];
  flow = "";
  /** An id to the name it goes by from its first appearance on. */
  names = new Map();

  text(value) {
    return value
      .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, "<jwt>")
      .replace(/(\/download\/(?:signed\/)?)[\w.~%-]{20,}/g, "$1<token>")
      .replace(/(localhost|127\.0\.0\.1):\d+/g, "$1")
      .replace(TIME, (_all, zone) => `<time ${zone ?? "without zone"}>`)
      // A stored file is named by an id without its dashes.
      .replace(/\/[0-9a-f]{32}(?=\.)/g, "/<name>")
      // A tracked change is numbered from the clock.
      .replace(/\bmike-(\d+)-\d{13}\b/g, "mike-$1-<clock>")
      .replace(UUID, (id) => {
        const key = id.toLowerCase();
        if (!this.names.has(key)) this.names.set(key, `<id ${this.names.size + 1}>`);
        return this.names.get(key);
      });
  }

  normalise(value) {
    if (typeof value === "string") return this.text(value);
    if (Array.isArray(value)) return value.map((item) => this.normalise(item));
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [this.text(key), key === "request_id" ? "<request>" : this.normalise(item)]));
    }
    return value;
  }

  add(entry) {
    this.entries.push({ flow: this.flow, ...entry, url: this.text(entry.url), body: this.normalise(entry.body) });
  }
}

/**
 * `value` with every list of objects in an order that does not depend on ids.
 * For answers the backend itself orders by id, or by a time that rows written
 * together share: their order differs between any two runs. An id that has
 * appeared before has a name in `names`, which is the same in both.
 */
export function unordered(value, names = new Map()) {
  if (Array.isArray(value)) {
    const key = (item) => JSON.stringify(item).replace(UUID, (id) => names.get(id.toLowerCase()) ?? "").replace(TIME, "").replace(/[0-9a-f]{32,}|\d{13}/g, "");
    const items = value.map((item) => unordered(item, names));
    return items.every((item) => item && typeof item === "object") ? items.map((item) => [key(item), item]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, item]) => item) : items;
  }
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, unordered(item, names)]));
  return value;
}

/** Where two recorded bodies differ, as `path: left | right`. */
export function differences(left, right, at = "") {
  if (Object.is(left, right)) return [];
  const both = (type) => type(left) && type(right);
  if (both(Array.isArray) || both((value) => value && typeof value === "object" && !Array.isArray(value))) {
    const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])];
    return keys.flatMap((key) => differences(left[key], right[key], `${at}.${key}`));
  }
  const shown = (value) => (value === undefined ? "absent" : JSON.stringify(value).slice(0, 160));
  return [`${at || "body"}: ${shown(left)} | ${shown(right)}`];
}

// --- People ------------------------------------------------------------------

export class UnexpectedStatus extends Error {}

/**
 * One person's client. With cookies it behaves as the browser does, Origin
 * header included; with a bearer token, as the older Word add-in does.
 */
export class Person {
  cookies = new Map();
  bearer = null;
  origin = WEB_ORIGIN;

  constructor(name, apiUrl, recorder) {
    this.name = name;
    this.apiUrl = apiUrl;
    this.recorder = recorder;
    for (const method of ["get", "post", "put", "patch", "delete"]) {
      this[method] = (url, options) => this.request(method.toUpperCase(), url, options);
    }
  }

  headers(extra = {}) {
    return {
      ...(this.origin ? { Origin: this.origin } : {}),
      ...(this.bearer ? { Authorization: `Bearer ${this.bearer}` } : {}),
      ...(!this.bearer && this.cookies.size
        ? { Cookie: [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ") }
        : {}),
      ...extra,
    };
  }

  #keepCookies(response) {
    for (const line of response.headers.getSetCookie()) {
      const [pair, ...attributes] = line.split(";");
      const [name, value] = [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)];
      if (attributes.some((attribute) => /max-age=0/i.test(attribute))) this.cookies.delete(name.trim());
      else this.cookies.set(name.trim(), value);
    }
  }

  /**
   * `expect` is the status, or a list of them. `keep` turns the parsed body
   * into what is recorded, for bodies no two runs would share.
   */
  async request(method, url, { json, body, headers, expect = 200, keep, note } = {}) {
    const response = await fetch(new URL(url, this.apiUrl), {
      method,
      redirect: "manual",
      headers: this.headers({ ...(json === undefined ? {} : { "Content-Type": "application/json" }), ...headers }),
      body: json === undefined ? body : JSON.stringify(json),
    });
    this.#keepCookies(response);
    const type = (response.headers.get("content-type") ?? "").split(";")[0];
    const bytes = Buffer.from(await response.arrayBuffer());
    const parsed =
      type === "application/json" ? JSON.parse(bytes.toString("utf8")) : type.startsWith("text/") ? bytes.toString("utf8") : bytes;
    const recorded =
      keep && response.ok
        ? keep(parsed, this.recorder.names)
        : Buffer.isBuffer(parsed)
          ? { bytes: parsed.length, sha256: createHash("sha256").update(parsed).digest("hex") }
          : type === "text/html"
            ? "<html>"
            : parsed;
    this.recorder.add({ who: this.name, method, url: url.replace(this.apiUrl, ""), status: response.status, type, body: recorded, ...(note ? { note } : {}) });
    if (![expect].flat().includes(response.status)) {
      const answer = typeof recorded === "string" ? recorded : JSON.stringify(recorded);
      throw new UnexpectedStatus(`${this.name}: ${method} ${this.recorder.text(url)} answered ${response.status}, expected ${expect}: ${answer.slice(0, 300)}`);
    }
    return parsed;
  }

  /** Post and read a server-sent event stream to its end; recorded by kind of event. */
  async stream(url, json, { expect = 200, method = "POST" } = {}) {
    const events = [];
    const text = await this.request(method, url, {
      json,
      expect,
      headers: { Accept: "text/event-stream" },
      keep: (raw) => {
        for (const line of String(raw).split("\n")) {
          if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
          events.push(JSON.parse(line.slice(6)));
        }
        // Sorted: a chat's title is written alongside its answer.
        return { events: [...new Set(events.map((event) => event.type))].sort(), done: String(raw).includes("[DONE]") };
      },
    });
    return { events, text };
  }
}

/** The six digits an authenticator app would show for this secret. */
export function totp(secret, at = Date.now()) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bits = [...secret.replace(/=+$/, "")].map((letter) => alphabet.indexOf(letter).toString(2).padStart(5, "0")).join("");
  const key = Buffer.from(bits.match(/.{8}/g).map((byte) => parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const digest = createHmac("sha1", key).update(counter).digest();
  const offset = digest.at(-1) & 15;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

// --- Model provider ----------------------------------------------------------

const textOf = (content) =>
  typeof content === "string" ? content : (content ?? []).filter((block) => block.type === "text").map((block) => block.text).join("\n");

/** Fixed answers for the prompts the flows cause; `Reply with exactly: X` answers X. */
function answer(body) {
  const system = textOf(body.system);
  const user = body.messages.filter((message) => message.role === "user").map((message) => textOf(message.content)).join("\n");
  const last = textOf(body.messages.findLast((message) => message.role === "user" && textOf(message.content))?.content);
  const toolRan = body.messages.some((message) => Array.isArray(message.content) && message.content.some((block) => block.type === "tool_result"));

  if (body.tools?.some((tool) => tool.name === "write_memory_file")) {
    if (toolRan) return { text: "Saved." };
    const revision = Number(/revision[^0-9]{0,40}(\d+)/i.exec(`${system}\n${user}`)?.[1] ?? 0);
    return {
      tool: "write_memory_file",
      input: { expectedRevision: revision, markdown: "- Prefers short answers.\n", changeSummary: "Noted a preference." },
    };
  }
  if (/Change five to six/.test(last) && body.tools?.some((tool) => tool.name === "edit_document")) {
    if (toolRan) return { text: "Changed." };
    const slug = /(doc-\d+): [^\n]*\n?contract\.docx/.exec(system)?.[1];
    return {
      tool: "edit_document",
      input: {
        doc_id: slug,
        edits: [
          { find: "five", replace: "six", context_before: "The term is ", context_after: " years." },
          { find: "monthly", replace: "weekly", context_before: "Rent is payable ", context_after: "." },
        ],
      },
    };
  }
  const exact = /Reply with exactly: ([^\n<]+)/.exec(last);
  if (exact) return { text: exact[1].trim() };
  if (system.includes('"column_index"')) {
    const cell = (index) => JSON.stringify({ column_index: index, summary: `Value ${index}`, flag: "green", reasoning: "Stated in the document." });
    return { text: `${[...user.matchAll(/^Column (\d+) —/gm)].map((match) => cell(Number(match[1]))).join("\n")}\n` };
  }
  if (system.includes('{"summary": string, "flag"')) {
    return { text: JSON.stringify({ summary: "Regenerated value", flag: "yellow", reasoning: "Checked again." }) };
  }
  if (system.includes('{"prompt": string}')) return { text: JSON.stringify({ prompt: "State the governing law." }) };
  if (system.startsWith("You compile legal playbooks")) {
    const rule = { id: "rule-1", name: "Term", concept: "The term of the lease", standard: { name: "Standard", criteria: "Five years or less", sampleClauses: [] }, sourceRefs: ["P2"] };
    return { text: JSON.stringify({ name: "Imported playbook", topics: [{ id: "topic-1", name: "Term", rules: [rule] }] }) };
  }
  if (system.startsWith("You are a cautious contract review system")) {
    const finding = { topicId: null, ruleId: null, ruleName: "Term", status: "unacceptable", quote: "The term is five years.", analysis: "Longer than allowed.", suggestedText: "The term is three years." };
    return { text: JSON.stringify({ summary: "The document was reviewed.", findings: [finding] }) };
  }
  return { text: "Stub answer" };
}

/** An Anthropic-compatible server on loopback, with every request it was sent. */
export async function startModelProvider(port) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    if (req.url.startsWith("/v1/models")) {
      const data = ["one", "two"].map((name) => ({ id: `stub/${name}`, name: `Stub ${name}`, type: "language", tags: ["tool-use"] }));
      return void res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ data }));
    }
    if (req.method !== "POST" || !req.url.startsWith("/v1/messages")) return void res.writeHead(404).end();
    const body = JSON.parse(raw);
    requests.push(body);
    const reply = answer(body);
    const block = reply.tool ? { type: "tool_use", id: `toolu_${requests.length}`, name: reply.tool, input: reply.input } : { type: "text", text: reply.text };
    const stop_reason = reply.tool ? "tool_use" : "end_turn";
    const message = { id: `msg_${requests.length}`, type: "message", role: "assistant", model: body.model, content: [block], stop_reason, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 20 } };
    if (!body.stream) return void res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(message));
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const event = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    event("message_start", { message: { ...message, content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } } });
    event("content_block_start", { index: 0, content_block: reply.tool ? { ...block, input: {} } : { type: "text", text: "" } });
    event("content_block_delta", {
      index: 0,
      delta: reply.tool ? { type: "input_json_delta", partial_json: JSON.stringify(reply.input) } : { type: "text_delta", text: reply.text },
    });
    event("content_block_stop", { index: 0 });
    event("message_delta", { delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 20 } });
    event("message_stop", {});
    res.end();
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  return { requests, url: `http://127.0.0.1:${port}/v1`, close: () => new Promise((resolve) => (server.closeAllConnections(), server.close(resolve))) };
}
