import type { Db } from "../types";
import { createBuilder } from "./builder";
import { Connections, type PostgresSettings } from "./pool";
import { verifyRole } from "./role";
import { Session } from "./session";

export type PostgresDb = {
  db: Db;
  /**
   * Throw unless the connected role can run the application, and do no more
   * (./role.ts). No statement of `db` is sent before this has passed.
   */
  verify(): Promise<void>;
  /** Wait for running statements, then close every connection. Later statements are refused. */
  close(): Promise<void>;
};

/**
 * Data access straight to Postgres, without PostgREST: the builder calls the
 * backend makes, compiled to one parameterised statement each
 * (docs/backend-architecture.md, "The Postgres driver"). Connects on first use.
 *
 * `unchecked` is for a connection that is not the backend's: a test's, as
 * somebody the backend must never run as.
 */
export function openPostgresDb(settings: PostgresSettings, unchecked?: "unchecked"): PostgresDb {
  const connections = new Connections(settings);
  // Statements go by the last check, and make the first one where nothing has:
  // a script or a worker thread has no boot check of its own.
  let accepted: Promise<void> | null = null;
  const check = (): Promise<void> =>
    (accepted = verifyRole(connections).catch((error) => {
      accepted = null;
      throw error;
    }));
  const accept = (): Promise<void> => accepted ?? check();
  return {
    db: createBuilder(new Session(connections, unchecked ? async () => {} : accept)),
    verify: () => connections.admit(check),
    close: () => connections.close(),
  };
}
