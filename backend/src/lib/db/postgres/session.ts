import type { DbResponse } from "../types";
import { CATALOG_SQL, parseCatalog, type Catalog } from "./catalog";
import {
  compileCall,
  compileStatement,
  type Call,
  type Compiled,
  type Rows,
  type Statement,
} from "./compile";
import { CatalogMiss, StatementError } from "./errors";
import type { Acting, Connections, TextRow } from "./pool";

/** Whose request a handle's statements are (./pool.ts, Acting). */
export type Identity = Pick<Acting, "scheme" | "credential">;
/** What a builder asks of a session. */
export type Statements = Pick<Session, "run" | "call">;

/** A statement in PostgREST's words, which the database's sign-in rules are written in. */
const METHOD = { select: "GET", insert: "POST", upsert: "POST", update: "PATCH", delete: "DELETE" } as const;

/** How long the catalog is believed after looking again found nothing new. */
const CATALOG_REFRESH_MS = 1_000;
/**
 * How old the catalog may get when nothing objects to it. Postgres itself
 * settles what a statement stores and which function it calls (./compile.ts);
 * this bounds the rest, which it would not object to: the primary key an
 * upsert falls back on, the foreign key an embed follows, and a second function
 * that makes a call ambiguous beside the one it has been calling.
 */
const CATALOG_MAX_AGE_MS = 60_000;
/** What Postgres says when a name or type it was given is not what it has. */
const OUTDATED = new Set(["42703", "42P01", "42883", "42725", "42804", "42704", "42P10"]);

/** A function was replaced since the catalog was read, and so was not called. */
class Replaced extends StatementError {
  constructor(name: string) {
    super({ code: "42883", message: `function public.${name} was replaced` }, 404);
  }
}

export type Response = DbResponse<any>;

const answer = (data: unknown, status: number, count: number | null = null): Response =>
  ({ data, error: null, count, status }) as Response;

const unsatisfiable = (details: string): StatementError =>
  new StatementError({ code: "PGRST103", message: "Requested range not satisfiable", details }, 416);

/** Refuse a row count `single()` or `maybeSingle()` does not allow, in supabase-js's words. */
function checkRows(rows: Rows, returned: number): void {
  if (rows === "one" && returned !== 1) {
    throw new StatementError(
      {
        code: "PGRST116",
        message: "Cannot coerce the result to a single JSON object",
        details: `The result contains ${returned} rows`,
      },
      406,
    );
  }
  if (rows === "maybe" && returned > 1) {
    throw new StatementError(
      {
        code: "PGRST116",
        message: "JSON object requested, multiple (or no) rows returned",
        details: `Results contain ${returned} rows, application/vnd.pgrst.object+json requires 1 row`,
      },
      406,
    );
  }
}

const parsed = (body: string | null | undefined): unknown => (body == null ? null : JSON.parse(body));

/** Runs compiled statements on a pool, against a cached catalog, and words the answers. */
export class Session {
  private catalog: Promise<Catalog> | null = null;
  private loadedAt = 0;
  /** When the catalog was read that last had nothing new for a statement. */
  private confirmedAt = 0;

  constructor(
    private readonly connections: Connections,
    /** Rejects while the connected role is one the backend must not run as. */
    private readonly accept: () => Promise<void>,
  ) {}

  private load(): Promise<Catalog> {
    this.loadedAt = Date.now();
    const loading = this.connections
      .read(CATALOG_SQL)
      .then(([row]) => parseCatalog(Object.values(row)[0] as string));
    this.catalog = loading;
    // A failed load is not an answer; the next statement asks again.
    loading.catch(() => {
      if (this.catalog === loading) this.catalog = null;
    });
    return loading;
  }

  private current(): Promise<Catalog> {
    const old = Date.now() - this.loadedAt > CATALOG_MAX_AGE_MS;
    return (old ? null : this.catalog) ?? this.load();
  }

  /** The catalog to try a statement on that `seen` did not fit: read again, unless someone just did. */
  private newerThan(seen: Promise<Catalog>, certain: boolean): Promise<Catalog> {
    if (this.catalog && this.catalog !== seen) return this.catalog;
    const confirmed = Date.now() - this.confirmedAt < CATALOG_REFRESH_MS;
    return confirmed && !certain ? seen : this.load();
  }

  /**
   * Compile a statement and send it. If it names what the catalog does not
   * have, or Postgres disagrees with the catalog, a migration may have come in
   * between, so no restart is needed after one: look again and, only if that
   * makes another statement of it, send that one. A first one that was sent
   * failed or called nothing, so it left nothing behind.
   */
  private async execute<C extends Compiled, T>(
    compile: (catalog: Catalog) => C, send: (compiled: C) => Promise<T>, acting?: Acting,
  ): Promise<T> {
    const seen = this.current();
    let first: C | null = null;
    let refusal: StatementError | null = null;
    try {
      first = compile(await seen);
      if (first.unknownColumn === null) return await send(first);
    } catch (error) {
      const doubtful = error instanceof CatalogMiss || (error instanceof StatementError && OUTDATED.has(error.code));
      if (!doubtful) throw error;
      refusal = error;
    }
    let changed = false;
    try {
      const second = compile(await this.newerThan(seen, refusal instanceof Replaced));
      if (second.unknownColumn !== null) return await this.refuse(second, acting);
      if (refusal && second.text === first?.text) throw refusal;
      changed = true;
      return await send(second);
    } finally {
      if (!changed) this.confirmedAt = this.loadedAt;
    }
  }

  /**
   * A column that is not in the catalog even now: the statement must not run,
   * because `t.name` can also mean a function of the row. EXPLAIN gets
   * Postgres's own words for the refusal, with its hint, without running it.
   */
  private async refuse({ text, values, unknownColumn }: Compiled, acting?: Acting): Promise<never> {
    await this.connections.read(`EXPLAIN ${text}`, values, acting);
    throw new StatementError({ code: "42703", message: `column ${unknownColumn} does not exist` }, 400);
  }

  private admit(work: () => Promise<Response>): Promise<Response> {
    return this.connections.admit(() => this.accept().then(work));
  }

  /**
   * The same statements as one signed-in user. The catalog is the session's:
   * it says what exists, which is the same for everybody.
   */
  as(identity: Identity): Statements {
    return { run: (statement) => this.run(statement, identity), call: (call) => this.call(call, identity) };
  }

  run(statement: Statement, identity?: Identity): Promise<Response> {
    const acting = identity && { ...identity, method: METHOD[statement.verb], path: `/${statement.table}` };
    return this.admit(() => (statement.verb === "select" ? this.select(statement, acting) : this.write(statement, acting)));
  }

  private async select(statement: Extract<Statement, { verb: "select" }>, acting?: Acting): Promise<Response> {
    const { limit, offset, rows } = statement;
    if (limit !== null && (limit < 0 || (limit === 0 && offset > 0))) {
      throw unsatisfiable("Limit should be greater than or equal to zero.");
    }
    const [row] = await this.execute(
      (catalog) => compileStatement(catalog, statement),
      ({ text, values }) => this.connections.read(text, values, acting),
      acting,
    );
    const returned = Number(row.returned);
    const total = row.total === null ? null : Number(row.total);
    if (total !== null && offset > total) {
      throw unsatisfiable(`An offset of ${offset} was requested, but there are only ${total} rows.`);
    }
    checkRows(rows, returned);
    // 206 Partial Content: the count says there is more than the page holds.
    return answer(parsed(row.body), total !== null && returned < total ? 206 : 200, total);
  }

  private write(statement: Exclude<Statement, { verb: "select" }>, acting?: Acting): Promise<Response> {
    const respond = (row: TextRow): Response => {
      checkRows(statement.rows, Number(row.returned));
      const created =
        statement.verb === "insert" ||
        (statement.verb === "upsert" && (statement.ignoreDuplicates || Number(row.inserted) > 0));
      if (created) return answer(parsed(row.body), 201);
      return answer(parsed(row.body), statement.returning || statement.verb === "upsert" ? 200 : 204);
    };
    return this.execute(
      (catalog) => compileStatement(catalog, statement),
      // PostgREST undoes a write whose single() finds no row or several.
      ({ text, values }) =>
        statement.rows === "one"
          ? this.connections.queryIf(text, values, ([row]) => respond(row), acting)
          : this.connections.query(text, values, acting).then(([row]) => respond(row)),
      acting,
    );
  }

  call(call: Call, identity?: Identity): Promise<Response> {
    const acting = identity && { ...identity, method: "POST", path: `/rpc/${call.name}` };
    return this.admit(() =>
      this.execute(
        (catalog) => compileCall(catalog, call),
        async ({ text, values, returns }) => {
          const [row] = await this.connections.query(text, values, acting);
          if (row.current === "f") throw new Replaced(call.name);
          return answer(parsed(row.body), returns === "void" ? 204 : 200);
        },
        acting,
      ),
    );
  }
}
