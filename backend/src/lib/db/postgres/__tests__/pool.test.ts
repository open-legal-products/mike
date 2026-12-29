import { createServer, type Server, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { Connections } from "../pool";

// A Postgres that lets a connection in and then says nothing more, or only
// `answer`, and never closes it, which no real server does on request.
// node-postgres itself is not replaced.
const message = (type: string, body: Buffer) => {
  const head = Buffer.alloc(5);
  head.write(type, 0);
  head.writeInt32BE(4 + body.length, 1);
  return Buffer.concat([head, body]);
};
const ready = message("Z", Buffer.from("I"));
let server: Server;
const sockets = new Set<Socket>();
/** Connections the backend has not closed its side of. */
let open = 0;
const listen = (letInAfterMs: number, answer?: Buffer) =>
  new Promise<string>((resolve) => {
    const welcome = Buffer.concat([message("R", Buffer.alloc(4)), ready]);
    server = createServer({ allowHalfOpen: true }, (socket) => {
      sockets.add(socket);
      open += 1;
      socket.on("error", () => {});
      socket.on("end", () => (open -= 1));
      socket.once("data", () => {
        setTimeout(() => socket.write(welcome), letInAfterMs);
        if (answer) socket.once("data", () => socket.write(answer));
      });
    }).listen(0, "127.0.0.1", () => resolve(`postgres://app:x@127.0.0.1:${(server.address() as AddressInfo).port}/mike`));
  });
afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  open = 0;
  await new Promise((resolve) => server.close(resolve));
});

describe("a connection that stalls right after it opened", () => {
  // Both parts of opening one share the limit, however they divide it.
  it.each([0, 300])("is given up, and closed, when the wait for a connection is over (let in after %i ms)", async (letInAfterMs) => {
    const connections = new Connections({ connectionString: await listen(letInAfterMs), acquireTimeoutMs: 400, answerTimeoutMs: 5_000 });
    const began = Date.now();
    await expect(connections.query("select 1")).rejects.toMatchObject({ code: "ETIMEDOUT", status: 503 });
    expect(Date.now() - began).toBeGreaterThanOrEqual(390);
    expect(Date.now() - began).toBeLessThan(700);
    await expect.poll(() => open).toBe(0);
    await connections.close();
  });
});

describe("a connection whose settings the server refuses, and which it then leaves open", () => {
  const refusal = message("E", Buffer.from("SERROR\0C42501\0Mpermission denied to set parameter\0\0"));
  it.each([
    ["ready for more", Buffer.concat([refusal, ready])],
    ["silent", refusal],
  ])("is closed at once, and whoever waits for it is told (%s)", async (_, answer) => {
    const connections = new Connections({ connectionString: await listen(0, answer), acquireTimeoutMs: 400, answerTimeoutMs: 5_000 });
    const outcome = connections.query("select 1").then(() => "answered", (error: { code?: string }) => error.code);
    const late = new Promise((resolve) => setTimeout(resolve, 1_000, "still waiting"));
    expect(await Promise.race([outcome, late])).toBe("42501");
    await expect.poll(() => open).toBe(0);
    await connections.close();
  });
});
