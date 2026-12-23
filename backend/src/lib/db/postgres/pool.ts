import type { Pool, PoolClient, QueryConfig } from "pg";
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
};

/** A result row, every value as Postgres printed it. */
export type TextRow = Record<string, string | null>;
type Run = (text: string, values?: readonly string[]) => Promise<TextRow[]>;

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
 * The connections of this process (a worker thread has its own). Opened by the
 * first statement, so a process that never reads the database never connects,
 * and `pg` itself is loaded only then: a Supabase deployment does not load it.
 */
export class Connections {
  private pool: Promise<Pool> | null = null;
  /** Work under way, from before its first statement until after its last. */
  private readonly admitted = new Set<Promise<unknown>>();
  private closing: Promise<void> | null = null;

  constructor(private readonly settings: PostgresSettings) {}

  private async open(): Promise<Pool> {
    const { Pool } = await import("pg");
    const { connectionString, statementMs, answerMs } = timeouts(this.settings);
    const pool = new Pool({
      connectionString,
      max: this.settings.poolMax ?? POOL_MAX,
      connectionTimeoutMillis: this.settings.acquireTimeoutMs ?? ACQUIRE_TIMEOUT_MS,
      idleTimeoutMillis: IDLE_TIMEOUT_MS,
      keepAlive: true,
      application_name: "mike-backend",
      ...(statementMs > 0 ? { statement_timeout: statementMs } : {}),
      query_timeout: answerMs,
      // Lets read() send its three statements without waiting in between.
      pipeline: true,
      // One-shot jobs end when their work does; the server and the worker hold
      // the event loop open themselves.
      allowExitOnIdle: true,
    });
    // An idle connection Postgres closed. The pool drops it; without a
    // listener the event would end the process.
    pool.on("error", (error) => {
      logEvent("warn", "db", "an idle database connection was lost", { code: connectFailure(error).code });
    });
    return pool;
  }

  /** Run `work` on one connection. A connection that failed is closed, not reused. */
  private async using<T>(work: (run: Run) => Promise<T>): Promise<T> {
    let client: PoolClient;
    try {
      client = await (await (this.pool ??= this.open())).connect();
    } catch (error) {
      throw connectFailure(error);
    }
    // The statement in flight rejects with the same error; this only keeps
    // the event from being unhandled.
    const ignore = () => {};
    client.on("error", ignore);
    let broken = false;
    const run: Run = async (text, values) => {
      const query: QueryConfig & { queryMode: "extended" } = {
        text,
        values: values ? [...values] : undefined,
        types: AS_TEXT,
        // The simple protocol, used for a statement without values, would run
        // several statements from one string.
        queryMode: "extended",
      };
      try {
        return (await client.query<TextRow>(query)).rows;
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
      client.release(broken);
    }
  }

  /** One statement, committed on its own. */
  query(text: string, values?: readonly string[]): Promise<TextRow[]> {
    return this.using((run) => run(text, values));
  }

  /**
   * One statement that Postgres does not let write anything, as PostgREST runs
   * a GET. That is what makes it safe to run again, and it does once if the
   * connection was lost.
   */
  async read(text: string, values?: readonly string[]): Promise<TextRow[]> {
    try {
      return await this.readOnly(text, values);
    } catch (error) {
      const lost = error instanceof Unreachable && (LOST.has(error.code) || error.code.startsWith("57P"));
      if (!lost) throw error;
      return await this.readOnly(text, values);
    }
  }

  private readOnly(text: string, values?: readonly string[]): Promise<TextRow[]> {
    return this.using(async (run) => {
      // Sent together, so the transaction costs no round trip of its own.
      // COMMIT ends a failed transaction too, by rolling it back.
      const answers = await Promise.allSettled([run("BEGIN READ ONLY"), run(text, values), run("COMMIT")]);
      const failed = answers.find((answer) => answer.status === "rejected");
      if (failed) throw failed.reason;
      return (answers[1] as PromiseFulfilledResult<TextRow[]>).value;
    });
  }

  /** One statement, committed only if `accept` returns without throwing. */
  queryIf<T>(text: string, values: readonly string[], accept: (rows: TextRow[]) => T): Promise<T> {
    return this.using(async (run) => {
      await run("BEGIN");
      let accepted: T;
      try {
        accepted = accept(await run(text, values));
      } catch (error) {
        // Closing a lost connection undoes its transaction. A failed rollback
        // marks the connection broken, which closes it.
        if (!(error instanceof Unreachable)) await run("ROLLBACK").catch(() => {});
        throw error;
      }
      await run("COMMIT");
      return accepted;
    });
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
    return (this.closing ??= Promise.allSettled(this.admitted).then(async () => (await this.pool)?.end()));
  }
}
