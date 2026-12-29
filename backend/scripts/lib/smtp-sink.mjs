// A mail server for tests: it listens on this machine only, takes every message
// and delivers none. Used in process by the suites in src/lib, by
// test-pg-direct-api.mjs and by e2e/builtin-auth.spec.ts.

import { createServer } from "node:net";

const decodePart = (body, encoding) => {
  if (encoding === "base64") return Buffer.from(body, "base64").toString("utf8");
  if (encoding !== "quoted-printable") return body;
  const bytes = body.replace(/=\r\n/g, "").replace(/=([0-9A-F]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  return Buffer.from(bytes, "latin1").toString("utf8");
};

function parsePart(raw) {
  const end = raw.indexOf("\r\n\r\n");
  const headers = Object.fromEntries(
    raw.slice(0, end).replace(/\r\n[ \t]+/g, " ").split("\r\n").map((line) => {
      const at = line.indexOf(":");
      return [line.slice(0, at).toLowerCase(), line.slice(at + 1).trim()];
    }),
  );
  return { headers, body: raw.slice(end + 4) };
}

/**
 * What a test looks at. `link` is the first one in the plain text, or in the
 * HTML of a message that has no other, as GoTrue's; `token` what follows its #token=.
 */
function parseMessage(envelope, raw) {
  const whole = parsePart(raw);
  const { headers } = whole;
  const boundary = /boundary="?([^";]+)"?/.exec(headers["content-type"] ?? "")?.[1];
  const found = boundary ? whole.body.split(`--${boundary}`).slice(1, -1).map((part) => parsePart(part.replace(/^\r\n/, ""))) : [whole];
  const parts = Object.fromEntries(
    found.map(({ headers: own, body }) => [
      (own["content-type"] ?? "text/plain").split(";")[0],
      decodePart(body.replace(/\r\n$/, ""), own["content-transfer-encoding"]?.toLowerCase()).replace(/\r\n/g, "\n"),
    ]),
  );
  const [text, html] = [parts["text/plain"] ?? "", parts["text/html"] ?? ""];
  const link = /https?:\/\/\S+/.exec(text)?.[0] ?? /href="(https?:[^"]+)"/.exec(html)?.[1].replaceAll("&amp;", "&") ?? null;
  return { ...envelope, headers, subject: headers.subject, text, html, link, token: /#token=(\S+)$/.exec(link ?? "")?.[1] ?? null };
}

/**
 * Start one. `port` 0 takes a free one. `refuse(address)` answers 550 to a
 * recipient it returns true for.
 */
export async function startSmtpSink({ port = 0, refuse = () => false } = {}) {
  const messages = [];
  const sockets = new Set();
  let connections = 0;
  const server = createServer((socket) => {
    connections += 1;
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.setEncoding("latin1");
    let [pending, data, from, to] = ["", null, "", []];
    const say = (line) => socket.write(`${line}\r\n`);
    say("220 sink");
    const command = (line) => {
      const verb = line.slice(0, 4).toUpperCase();
      const address = /<([^>]*)>/.exec(line)?.[1] ?? "";
      if (verb === "EHLO" || verb === "HELO") return say("250 sink");
      if (verb === "MAIL") return ([from, to] = [address, []]), say("250 ok");
      if (verb === "RCPT") return refuse(address) ? say(`550 no mailbox ${address}`) : (to.push(address), say("250 ok"));
      if (verb === "DATA") return (data = ""), say("354 go on");
      if (verb === "QUIT") return socket.end("221 bye\r\n");
      return say(verb === "RSET" || verb === "NOOP" ? "250 ok" : "502 not here");
    };
    socket.on("data", (chunk) => {
      pending += chunk;
      for (;;) {
        const end = pending.indexOf(data === null ? "\r\n" : "\r\n.\r\n");
        if (end < 0) return;
        const taken = pending.slice(0, end);
        pending = pending.slice(end + (data === null ? 2 : 5));
        if (data === null) {
          command(taken);
        } else {
          data = null;
          messages.push(parseMessage({ from, to }, taken.replace(/\r\n\.\./g, "\r\n.")));
          say("250 taken");
        }
      }
    });
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(port, "127.0.0.1", resolve));

  return {
    port: server.address().port,
    messages,
    /** How often anybody connected. */
    connections: () => connections,
    /** The newest message to `address` with this in its subject, once there is one after the first `after`. */
    async waitFor(address, subject = "", { after = 0, timeoutMs = 10_000 } = {}) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const found = messages.slice(after).filter(({ to, subject: its }) => to.includes(address) && its.includes(subject)).at(-1);
        if (found) return found;
        if (Date.now() > deadline) throw new Error(`no message "${subject}" came for ${address}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    },
    close: () =>
      new Promise((resolve) => {
        server.close(resolve);
        for (const socket of sockets) socket.destroy();
      }),
  };
}
