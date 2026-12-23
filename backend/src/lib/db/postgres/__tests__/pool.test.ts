import { createServer, type Server, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { Connections } from "../pool";

// A Postgres that lets a connection in and then says nothing more, which no
// real server does on request. node-postgres itself is not replaced.
let server: Server;
const sockets = new Set<Socket>();
const listen = (letInAfterMs: number) =>
  new Promise<string>((resolve) => {
    const message = (type: string, body: Buffer) => {
      const head = Buffer.alloc(5);
      head.write(type, 0);
      head.writeInt32BE(4 + body.length, 1);
      return Buffer.concat([head, body]);
    };
    const welcome = Buffer.concat([message("R", Buffer.alloc(4)), message("Z", Buffer.from("I"))]);
    server = createServer((socket) => {
      sockets.add(socket);
      socket.on("error", () => {});
      socket.on("close", () => sockets.delete(socket));
      socket.once("data", () => setTimeout(() => socket.write(welcome), letInAfterMs));
    }).listen(0, "127.0.0.1", () => resolve(`postgres://app:x@127.0.0.1:${(server.address() as AddressInfo).port}/mike`));
  });
afterEach(async () => {
  for (const socket of sockets) socket.destroy();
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
    await expect.poll(() => sockets.size).toBe(0);
    await connections.close();
  });
});
