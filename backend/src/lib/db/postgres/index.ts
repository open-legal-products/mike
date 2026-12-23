import type { Db } from "../types";
import { createBuilder } from "./builder";
import { Connections, type PostgresSettings } from "./pool";
import { verifyRole } from "./role";
import { Session } from "./session";

export type PostgresDb = {
  db: Db;
  /** Throw unless the connected role can run the application, and do no more (./role.ts). */
  verify(): Promise<void>;
  /** Wait for running statements, then close every connection. Later statements are refused. */
  close(): Promise<void>;
};

/**
 * Data access straight to Postgres, without PostgREST: the builder calls the
 * backend makes, compiled to one parameterised statement each
 * (docs/backend-architecture.md, "The Postgres driver"). Connects on first use.
 */
export function openPostgresDb(settings: PostgresSettings): PostgresDb {
  const connections = new Connections(settings);
  return {
    db: createBuilder(new Session(connections)),
    verify: () => connections.admit(() => verifyRole(connections)),
    close: () => connections.close(),
  };
}
