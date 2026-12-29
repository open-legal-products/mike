import { randomBytes } from "node:crypto";
import type { Db } from "../types";
import { createBuilder } from "./builder";
import { Connections, type PostgresSettings } from "./pool";
export type { SqlClient } from "./pool";
import { DATA_LOGIN, verifyRole, type LoginPurpose } from "./role";
import { Session } from "./session";

export type PostgresDb = {
  db: Db;
  /** A connection for a library that writes its own statements; to be released. As for `db`, only once the role has been checked. */
  lend(): ReturnType<Connections["lend"]>;
  /**
   * Throw unless the connected role can do what it is for, and no more
   * (./role.ts). No statement of `db` is sent before this has passed.
   */
  verify(): Promise<void>;
  /** Whether `other` is connected to this very database, and not to a copy of it or another one like it. */
  sharesDatabaseWith(other: PostgresDb): Promise<boolean>;
  /** For {@link sharesDatabaseWith}: whether this database carries the mark. */
  sees(mark: string): Promise<boolean>;
  /** Wait for running statements, then close every connection. Later statements are refused. */
  close(): Promise<void>;
};

/**
 * Data access straight to Postgres, without PostgREST: the builder calls the
 * backend makes, compiled to one parameterised statement each
 * (docs/backend-architecture.md, "The Postgres driver"). Connects on first use.
 *
 * `unchecked` is for a connection that is not the backend's: the operator's own
 * (jobs/authAdmin.ts), or a test's, as somebody the backend must never run as.
 */
export function openPostgresDb(settings: PostgresSettings, purpose: LoginPurpose | "unchecked" = DATA_LOGIN): PostgresDb {
  const connections = new Connections(settings);
  // Statements go by the last check, and make the first one where nothing has:
  // a script or a worker thread has no boot check of its own.
  let accepted: Promise<void> | null = null;
  const check = async (): Promise<void> => {
    if (purpose === "unchecked") return;
    await (accepted = verifyRole(connections, purpose).catch((error) => {
      accepted = null;
      throw error;
    }));
  };
  const accept = (): Promise<void> => accepted ?? check();
  return {
    db: createBuilder(new Session(connections, accept)),
    lend: async () => {
      await accept();
      return connections.lend();
    },
    verify: () => connections.admit(check),
    sharesDatabaseWith: (other) =>
      connections.admit(() => {
        const mark = String(randomBytes(8).readBigInt64BE());
        return connections.whileMarked(mark, () => other.sees(mark));
      }),
    sees: (mark) => connections.admit(() => connections.sees(mark)),
    close: () => connections.close(),
  };
}
