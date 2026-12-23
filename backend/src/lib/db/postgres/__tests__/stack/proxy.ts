import { connect, createServer, type AddressInfo, type Socket } from "node:net";

export type Proxy = {
  /** `connectionString`, through this proxy. */
  through(connectionString: string): string;
  /** Drop every connection, as a restart or a failover does. */
  cut(): void;
  /** Stop answering without closing anything, as a lost network path does. */
  silent: boolean;
  /**
   * SQL to break on its way to Postgres, wherever it is sent: its last letter
   * arrives as another one, so that Postgres refuses this statement alone.
   */
  garble: string | null;
  /** Refuse new connections, and drop the open ones. */
  stop(): Promise<void>;
  /** Accept connections again, on the same port. */
  start(): Promise<void>;
};

/** Same length, so the protocol's own counts stay right. */
function garbled(chunk: Buffer, sql: string): void {
  for (let at = chunk.indexOf(sql); at >= 0; at = chunk.indexOf(sql, at + sql.length)) {
    chunk.write("_", at + sql.length - 1);
  }
}

/** A stand-in for the network in front of Postgres, so that a test can break it. */
export async function openProxy(connectionString: string): Promise<Proxy> {
  const target = new URL(connectionString);
  const sockets = new Set<Socket>();
  let port = 0;
  const server = createServer((inbound) => {
    const outbound = connect({ host: target.hostname, port: Number(target.port) });
    for (const [socket, other] of [[inbound, outbound], [outbound, inbound]]) {
      sockets.add(socket);
      socket.on("error", () => {});
      socket.on("data", (chunk: Buffer) => {
        if (proxy.garble && socket === inbound) garbled(chunk, proxy.garble);
        if (!proxy.silent) other.write(chunk);
      });
      socket.on("close", () => {
        sockets.delete(socket);
        other.destroy();
      });
    }
  });
  const proxy: Proxy = {
    silent: false,
    garble: null,
    through(url) {
      const changed = new URL(url);
      changed.host = `127.0.0.1:${port}`;
      return changed.toString();
    },
    cut: () => sockets.forEach((socket) => socket.destroy()),
    async stop() {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      proxy.cut();
      await closed;
    },
    async start() {
      await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
      port = (server.address() as AddressInfo).port;
    },
  };
  await proxy.start();
  return proxy;
}
