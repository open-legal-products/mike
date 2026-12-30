import type { Connection, Pool, PoolClient, QueryConfig, QueryResult } from "pg";
import { logEvent } from "../../log";
import { connectFailure, statementFailure, Unreachable } from "./errors";

/** PostgREST's own defaults for its pool (`db-pool`, `db-pool-acquisition-timeout`). */
const POOL_MAX = 10;
const ACQUIRE_TIMEOUT_MS = 10_000;
const IDLE_TIMEOUT_MS = 30_000;
const STATEMENT_TIMEOUT_MS = 60_000;
/** How long after Postgres should have given up the client does, on a connection that went silent. */
const SILENCE_MS = 5_000;
/** The longest a Node timer waits; it fires at once when asked for more. */
const LONGEST_MS = 2 ** 31 - 1;

export type PostgresSettings = {
  connectionString: string;
  poolMax?: number;
  /** Both the wait for a free connection and the wait for a new one to open. */
  acquireTimeoutMs?: number;
  /** 0 leaves the server's setting alone. `?statement_timeout=` in the URL wins. */
  statementTimeoutMs?: number;
  /** When to give up on an answer, whatever the server does. `?query_timeout=` in the URL wins. */
  answerTimeoutMs?: number;
  /**
   * For the login that reaches rows only as a signed-in user: row-level
   * security stays on, where every other login of the backend switches it off
   * to be told when it would lose rows.
   */
  rowSecurity?: true;
};

/**
 * Whose request a statement is, for the login above. The database is handed
 * the caller's own credential and looks the session up itself
 * (authz.begin_request, in migrations/20261229_11_authz_request_identity.sql); the
 * method and path are PostgREST's words for what is asked, which the sign-in
 * rules there go by.
 */
export type Acting = { scheme: "session" | "jwt"; credential: string; method: string; path: string };

/** What {@link Connections.lend} is for, wherever it is passed on: a connection that is asked, and not let go of. */
export type SqlClient = Pick<PoolClient, "query">;

/** A result row, every value as Postgres printed it. */
export type TextRow = Record<string, string | null>;
type Run = (text: string, values?: readonly string[], begin?: "BEGIN READ ONLY") => Promise<TextRow[]>;
type Statement = QueryConfig & { queryMode: "extended" };

/** A Date would round a timestamp to milliseconds, so nothing is parsed here. */
const AS_TEXT = { getTypeParser: () => (value: string) => value } as unknown as QueryConfig["types"];

/**
 * Both time limits, and the URL without them. node-postgres sends the first to
 * Postgres when a connection opens; a pooler that refuses startup settings
 * needs `?statement_timeout=0`, which sends nothing. The second runs here and
 * is never off: nothing else ends the wait for a peer that stopped answering
 * and left the connection open.
 */
function timeouts(settings: PostgresSettings): { connectionString: string; statementMs: number; answerMs: number } {
  const url = new URL(settings.connectionString);
  const given = (name: string, setting: number | undefined, fallback: number): number => {
    const value = url.searchParams.get(name);
    url.searchParams.delete(name);
    const ms = value === null ? (setting ?? fallback) : Number(value);
    return Number.isSafeInteger(ms) && ms >= 0 ? Math.min(ms, LONGEST_MS) : fallback;
  };
  const statementMs = given("statement_timeout", settings.statementTimeoutMs, STATEMENT_TIMEOUT_MS);
  const answerMs = Math.min((statementMs || STATEMENT_TIMEOUT_MS) + SILENCE_MS, LONGEST_MS);
  return { statementMs, answerMs: given("query_timeout", settings.answerTimeoutMs, answerMs) || answerMs, connectionString: url.toString() };
}

/** The other side had closed the connection, noticed while reading from it or while writing to it. */
const LOST = new Set(["ECONNRESET", "EPIPE"]);

/**
 * Send a statement right behind the BEGIN READ ONLY it is to run in, as one
 * query of two results. Postgres skips whatever follows a failure until the
 * next Sync, and here there is one only at the end: if BEGIN fails the
 * statement does not run. As two queries, with a Sync each, it would go on
 * outside the transaction, free to write.
 */
function sendReadOnly({ Query }: typeof import("pg"), client: PoolClient, statement: Statement): Promise<TextRow[]> {
  return new Promise((resolve, reject) => {
    const query = new Query(statement, (error: unknown, results: unknown) =>
      error ? reject(error) : resolve((results as [QueryResult, QueryResult<TextRow>])[1].rows),
    );
    const submit = query.submit;
    query.submit = (connection: Connection) => {
      connection.parse({ text: "BEGIN READ ONLY", name: "", types: [] }, true);
      connection.bind({}, true);
      connection.execute(null, true);
      return submit.call(query, connection);
    };
    client.query(query);
  });
}

/**
 * The connections of this process (a worker thread has its own). Opened by the
 * first statement, so a process that never reads the database never connects,
 * and `pg` itself is loaded only then: a Supabase deployment does not load it.
 */
export class Connections {
  private pool: Promise<{ pool: Pool; pg: typeof import("pg") }> | null = null;
  /** Work under way, from before its first statement until after its last. */
  private readonly admitted = new Set<Promise<unknown>>();
  private closing: Promise<void> | null = null;

  constructor(private readonly settings: PostgresSettings) {}

  private async open() {
    const pg = await import("pg");
    const { connectionString, statementMs, answerMs } = timeouts(this.settings);
    const acquireMs = this.settings.acquireTimeoutMs ?? ACQUIRE_TIMEOUT_MS;
    const pool = new pg.Pool({
      connectionString,
      // pg-pool stops its clock when Postgres lets a new connection in, before
      // onConnect. What that sends gets what is left.
      Client: class extends pg.Client {
        readonly openBy = Date.now() + acquireMs;
      },
      max: this.settings.poolMax ?? POOL_MAX,
      connectionTimeoutMillis: acquireMs,
      idleTimeoutMillis: IDLE_TIMEOUT_MS,
      keepAlive: true,
      application_name: "mike-backend",
      ...(statementMs > 0 ? { statement_timeout: statementMs } : {}),
      query_timeout: answerMs,
      // Lets read() send its statement and COMMIT without waiting in between.
      pipeline: true,
      // The boot check looks at one connection (./role.ts), and what a role may
      // do can change under a running backend. If row-level security starts to
      // apply to it, Postgres is to say so. It would otherwise leave rows out,
      // and an account without rows is one that asks for no second factor.
      onConnect: async (client) => {
        const { openBy, connection } = client as unknown as { openBy: number; connection: Connection };
        try {
          const rowSecurity = this.settings.rowSecurity ? "on" : "off";
          await client.query({ text: `SET row_security = ${rowSecurity}`, query_timeout: Math.max(1, openBy - Date.now()) } as QueryConfig);
        } catch (error) {
          // pg-pool says that this failed only once the connection is gone, and
          // for that it waits for the other side to close it as well.
          connection.stream.destroy();
          throw error;
        }
      },
      // One-shot jobs end when their work does; the server and the worker hold
      // the event loop open themselves.
      allowExitOnIdle: true,
    });
    // An idle connection Postgres closed. The pool drops it; without a
    // listener the event would end the process.
    pool.on("error", (error) => {
      logEvent("warn", "db", "an idle database connection was lost", { code: connectFailure(error).code });
    });
    return { pool, pg };
  }

  /**
   * Run `work` on one connection. One that failed is closed, not reused, and so
   * is one still in a transaction: whoever had it next would be in there too.
   */
  private async using<T>(work: (run: Run) => Promise<T>): Promise<T> {
    let client: PoolClient;
    let pg: typeof import("pg");
    try {
      const opened = await (this.pool ??= this.open());
      pg = opened.pg;
      client = await opened.pool.connect();
    } catch (error) {
      throw connectFailure(error);
    }
    // The statement in flight rejects with the same error; this only keeps
    // the event from being unhandled.
    const ignore = () => {};
    client.on("error", ignore);
    let broken = false;
    const run: Run = async (text, values, begin) => {
      const statement: Statement = {
        text,
        values: values ? [...values] : undefined,
        types: AS_TEXT,
        // The simple protocol, used for a statement without values, would run
        // several statements from one string.
        queryMode: "extended",
      };
      try {
        return begin ? await sendReadOnly(pg, client, statement) : (await client.query<TextRow>(statement)).rows;
      } catch (error) {
        const failure = statementFailure(error);
        broken ||= failure instanceof Unreachable;
        throw failure;
      }
    };
    try {
      return await work(run);
    } finally {
      client.off("error", ignore);
      client.release(broken || client.getTransactionStatus() !== "I");
    }
  }

  /**
   * A connection for a library that writes its own statements (Better Auth,
   * through Kysely), which hands it back with `release`. {@link close} waits for
   * that, as pg-pool's own `end` does.
   */
  async lend(): Promise<PoolClient> {
    if (this.closing) throw connectFailure(new Error("The database connections are closed"));
    let client: PoolClient;
    try {
      client = await (await (this.pool ??= this.open())).pool.connect();
    } catch (error) {
      throw connectFailure(error);
    }
    // As in using(): the borrower listens for its statements only, and a
    // connection lost under it would end the process. The pool drops a lost one.
    const ignore = () => {};
    client.on("error", ignore);
    const { release } = client;
    client.release = (error) => {
      client.off("error", ignore);
      release.call(client, error);
    };
    return client;
  }

  /**
   * One statement as a signed-in user: in a transaction that first takes the
   * role the policies are written for and has the database establish who is
   * asking. All of it is sent at once. If the database refuses the credential
   * the transaction is over, so the statement behind it is refused too, and
   * the refusal reported is the first one.
   */
  private as<T>(
    acting: Acting, begin: "BEGIN" | "BEGIN READ ONLY", text: string, values: readonly string[] | undefined,
    accept?: (rows: TextRow[]) => T,
  ): Promise<T | TextRow[]> {
    return this.using(async (run) => {
      const steps = [
        run(begin),
        run("SET LOCAL ROLE authenticated"),
        run("SELECT authz.begin_request($1, $2, $3, $4)", [acting.scheme, acting.credential, acting.method, acting.path]),
        run(text, values),
      ];
      // After a failure this ends the transaction without keeping anything.
      if (!accept) steps.push(run("COMMIT"));
      const settled = await Promise.allSettled(steps);
      const failed = settled.find((step): step is PromiseRejectedResult => step.status === "rejected");
      if (failed) {
        if (accept && !(failed.reason instanceof Unreachable)) await run("ROLLBACK").catch(() => {});
        throw failed.reason;
      }
      const rows = (settled[3] as PromiseFulfilledResult<TextRow[]>).value;
      if (!accept) return rows;
      let accepted: T;
      try {
        accepted = accept(rows);
      } catch (error) {
        await run("ROLLBACK").catch(() => {});
        throw error;
      }
      await run("COMMIT");
      return accepted;
    });
  }

  /** One statement, committed on its own. */
  query(text: string, values?: readonly string[], acting?: Acting): Promise<TextRow[]> {
    if (acting) return this.as(acting, "BEGIN", text, values) as Promise<TextRow[]>;
    return this.using((run) => run(text, values));
  }

  /**
   * One statement that Postgres does not let write anything, as PostgREST runs
   * a GET. That is what makes it safe to run again, and it does once if the
   * connection was lost.
   */
  async read(text: string, values?: readonly string[], acting?: Acting): Promise<TextRow[]> {
    try {
      return await this.readOnly(text, values, acting);
    } catch (error) {
      const lost = error instanceof Unreachable && (LOST.has(error.code) || error.code.startsWith("57P"));
      if (!lost) throw error;
      return await this.readOnly(text, values, acting);
    }
  }

  private readOnly(text: string, values?: readonly string[], acting?: Acting): Promise<TextRow[]> {
    if (acting) return this.as(acting, "BEGIN READ ONLY", text, values) as Promise<TextRow[]>;
    return this.using(async (run) => {
      // Sent together, so the transaction costs no round trip of its own.
      // COMMIT ends a failed transaction too, by rolling it back.
      const [read, end] = await Promise.allSettled([run(text, values, "BEGIN READ ONLY"), run("COMMIT")]);
      if (read.status === "rejected") throw read.reason;
      if (end.status === "rejected") throw end.reason;
      return read.value;
    });
  }

  /** One statement, committed only if `accept` returns without throwing. */
  queryIf<T>(text: string, values: readonly string[], accept: (rows: TextRow[]) => T, acting?: Acting): Promise<T> {
    if (acting) return this.as(acting, "BEGIN", text, values, accept) as Promise<T>;
    return this.using(async (run) => {
      await run("BEGIN");
      let accepted: T;
      try {
        accepted = accept(await run(text, values));
      } catch (error) {
        // Closing a connection undoes its transaction: a lost one, and also one
        // where the rollback failed.
        if (!(error instanceof Unreachable)) await run("ROLLBACK").catch(() => {});
        throw error;
      }
      await run("COMMIT");
      return accepted;
    });
  }

  /**
   * Leave a mark that only connections to this same database can see, while
   * `work` runs: an advisory lock, which is written nowhere, a copy of the
   * database does not have, and ends with its transaction, so that a pooler may
   * hand this connection to somebody else afterwards.
   */
  whileMarked<T>(mark: string, work: () => Promise<T>): Promise<T> {
    return this.using(async (run) => {
      await run("BEGIN");
      try {
        await run("SELECT pg_catalog.pg_advisory_xact_lock($1::bigint)", [mark]);
        return await work();
      } finally {
        await run("ROLLBACK").catch(() => {});
      }
    });
  }

  /** Whether somebody has left that mark in the database these connections reach. */
  async sees(mark: string): Promise<boolean> {
    const [row] = await this.query("SELECT pg_catalog.pg_try_advisory_xact_lock($1::bigint) AS free", [mark]);
    return row.free !== "t";
  }

  /**
   * Do `work`, which may send several statements with pauses in between, so
   * that {@link close} waits for all of it. Refused once closing has begun: it
   * would open connections nobody closes.
   */
  async admit<T>(work: () => Promise<T>): Promise<T> {
    if (this.closing) throw connectFailure(new Error("The database connections are closed"));
    const running = work();
    this.admitted.add(running);
    try {
      return await running;
    } finally {
      this.admitted.delete(running);
    }
  }

  /** Admit nothing more, wait for what was admitted, then close every connection. For good. */
  close(): Promise<void> {
    return (this.closing ??= Promise.allSettled(this.admitted).then(async () => (await this.pool)?.pool.end()));
  }
}
