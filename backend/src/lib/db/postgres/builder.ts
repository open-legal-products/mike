import type { Db, DbQuery, DbResult, DbTable } from "../types";
import type { Call, Payload, Rows, Statement } from "./compile";
import { StatementError, unsupported } from "./errors";
import { parseAlternatives, parseCondition, parseMembership, parseName, parseSelect, type Filter } from "./grammar";
import type { Response, Statements } from "./session";

/**
 * The chainable builder. Like supabase-js, a mistake in a chain becomes the
 * `error` of its answer, and a chain runs each time it is awaited.
 */

type Verb = Statement["verb"];
type Draft = { statement: Statement } | { call: Call };
const FILTERED = ["select", "update", "delete"] as const;
const WRITES = ["insert", "upsert", "update", "delete"] as const;

/** An option this driver would otherwise ignore in silence. */
function checkOptions(method: string, options: object | undefined, known: readonly string[]): void {
  const unknown = Object.keys(options ?? {}).find((name) => !known.includes(name));
  if (unknown) throw unsupported(`${method}() option ${JSON.stringify(unknown)} is not supported`);
}

function rowCount(value: unknown, what: string): number {
  if (!Number.isSafeInteger(value)) throw unsupported(`${what} must be a whole number`);
  return value as number;
}

class Query implements DbQuery<any> {
  private draft: Draft | null = null;
  private failure: StatementError | null = null;
  private throws = false;

  constructor(
    private readonly session: Statements,
    start: () => Draft,
  ) {
    this.attempt(() => {
      this.draft = start();
    });
  }

  /** Keep the first mistake: later ones usually follow from it. */
  private attempt(step: () => void): this {
    if (this.failure) return this;
    try {
      step();
    } catch (error) {
      if (!(error instanceof StatementError)) throw error;
      this.failure = error;
    }
    return this;
  }

  private refine<V extends Verb>(
    method: string,
    verbs: readonly V[],
    change: (statement: Extract<Statement, { verb: V }>) => void,
  ): this {
    return this.attempt(() => {
      const statement = this.draft && "statement" in this.draft ? this.draft.statement : null;
      if (!statement || !(verbs as readonly Verb[]).includes(statement.verb)) {
        throw unsupported(`${method}() is not supported on ${statement?.verb ?? "rpc"}()`);
      }
      change(statement as Extract<Statement, { verb: V }>);
    });
  }

  private where(method: string, filter: () => Filter): this {
    return this.refine(method, FILTERED, (statement) => void statement.filters.push(filter()));
  }

  select(columns: string): DbQuery<any> {
    return this.refine("select", WRITES, (statement) => {
      if (statement.returning) throw unsupported("select() was already called");
      const selection = parseSelect(columns ?? "*");
      if (selection.embeds.length > 0) throw unsupported("a write cannot return an embedded relation");
      statement.returning = selection;
    });
  }

  eq(column: string, value: any): this {
    return this.where("eq", () => [parseCondition(column, "eq", value)]);
  }
  neq(column: string, value: any): this {
    return this.where("neq", () => [parseCondition(column, "neq", value)]);
  }
  gt(column: string, value: any): this {
    return this.where("gt", () => [parseCondition(column, "gt", value)]);
  }
  gte(column: string, value: any): this {
    return this.where("gte", () => [parseCondition(column, "gte", value)]);
  }
  lt(column: string, value: any): this {
    return this.where("lt", () => [parseCondition(column, "lt", value)]);
  }
  lte(column: string, value: any): this {
    return this.where("lte", () => [parseCondition(column, "lte", value)]);
  }
  ilike(column: string, pattern: string): this {
    return this.where("ilike", () => [parseCondition(column, "ilike", pattern)]);
  }
  is(column: string, value: boolean | null): this {
    return this.where("is", () => [parseCondition(column, "is", value)]);
  }
  in(column: string, values: readonly any[]): this {
    return this.where("in", () => [parseMembership(column, values)]);
  }
  not(column: string, operator: string, value: any): this {
    return this.where("not", () => [parseCondition(column, operator, value, true)]);
  }
  filter(column: string, operator: string, value: any): this {
    return this.where("filter", () => [parseCondition(column, operator, value)]);
  }
  or(filters: string, ...rest: unknown[]): this {
    return this.where("or", () => {
      if (rest.length > 0) throw unsupported("or() options are not supported");
      return parseAlternatives(filters);
    });
  }

  order(column: string, options?: { ascending?: boolean; nullsFirst?: boolean }): this {
    return this.refine("order", ["select"], (statement) => {
      checkOptions("order", options, ["ascending", "nullsFirst"]);
      statement.order.push({
        column: parseName(column, "column"),
        ascending: options?.ascending ?? true,
        nullsFirst: options?.nullsFirst ?? null,
      });
    });
  }
  limit(count: number, ...rest: unknown[]): this {
    return this.refine("limit", ["select"], (statement) => {
      if (rest.length > 0) throw unsupported("limit() options are not supported");
      statement.limit = rowCount(count, "limit()");
    });
  }
  range(from: number, to: number, ...rest: unknown[]): this {
    return this.refine("range", ["select"], (statement) => {
      if (rest.length > 0) throw unsupported("range() options are not supported");
      if (rowCount(from, "range()") < 0) throw unsupported("range() starts at 0");
      statement.offset = from;
      statement.limit = rowCount(to, "range()") - from + 1;
    });
  }

  private rows(method: string, rows: Rows): DbResult<any> {
    return this.refine(method, ["select", ...WRITES], (statement) => {
      if (statement.verb !== "select" && !statement.returning) throw unsupported(`${method}() on a write needs select()`);
      statement.rows = rows;
    });
  }
  single(): DbResult<any> {
    return this.rows("single", "one");
  }
  maybeSingle(): DbResult<any> {
    return this.rows("maybeSingle", "maybe");
  }

  throwOnError(): this {
    this.throws = true;
    return this;
  }

  then<Fulfilled = Response, Rejected = never>(
    onfulfilled?: ((value: Response) => Fulfilled | PromiseLike<Fulfilled>) | null,
    onrejected?: ((reason: any) => Rejected | PromiseLike<Rejected>) | null,
  ): PromiseLike<Fulfilled | Rejected> {
    return this.respond().then(onfulfilled, onrejected);
  }

  private async respond(): Promise<Response> {
    try {
      if (this.failure || !this.draft) throw this.failure;
      return await ("call" in this.draft ? this.session.call(this.draft.call) : this.session.run(this.draft.statement));
    } catch (error) {
      if (!(error instanceof StatementError) || this.throws) throw error;
      return { data: null, error: error.failure, count: null, status: error.status } as unknown as Response;
    }
  }
}

/** As supabase-js writes it: a bigint is sent as text, which Postgres reads back exactly. */
function toJson(value: unknown, what: string): string {
  try {
    return JSON.stringify(value, (_, inner) => (typeof inner === "bigint" ? inner.toString() : inner));
  } catch {
    throw unsupported(`${what} cannot be written as JSON`);
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Keys JSON keeps. */
const sentKeys = (values: Record<string, unknown>): string[] =>
  Object.keys(values).filter((key) => !["undefined", "function", "symbol"].includes(typeof values[key]));

function payload(method: string, values: unknown): Payload {
  const many = Array.isArray(values);
  const rows: unknown[] = many ? values : [values];
  if (!rows.every(isRecord)) throw unsupported(`${method}() takes a row or a list of rows`);
  // supabase-js lists the keys of every row of a list, undefined ones too;
  // for a lone row PostgREST reads them from the JSON, which has dropped those.
  const columns = many ? [...new Set(rows.flatMap((row) => Object.keys(row as object)))] : sentKeys(rows[0] as Record<string, unknown>);
  return { json: toJson(values, `the ${method}() payload`), columns: columns.sort(), many };
}

/** The data handle over a session. */
export function createBuilder(session: Statements): Db {
  const from = (name: string): DbTable => {
    if (typeof name !== "string" || name.trim() === "") {
      throw new Error("Invalid relation name: relation must be a non-empty string.");
    }
    const query = (statement: (table: string) => Statement) =>
      new Query(session, () => ({ statement: statement(parseName(name, "table")) }));
    const target = (table: string) => ({ table, filters: [], returning: null, rows: "many" as const });
    return {
      select: (columns, options) =>
        query((table) => {
          checkOptions("select", options, ["count", "head"]);
          if (options?.count !== undefined && options.count !== "exact") {
            throw unsupported('select() counts only with count: "exact"');
          }
          return {
            verb: "select",
            table,
            selection: parseSelect(columns ?? "*"),
            filters: [],
            order: [],
            limit: null,
            offset: 0,
            count: options?.count === "exact",
            head: options?.head ?? false,
            rows: "many",
          };
        }),
      insert: (values, ...rest: unknown[]) =>
        query((table) => {
          checkOptions("insert", rest[0] as object | undefined, []);
          return { ...target(table), verb: "insert", payload: payload("insert", values) };
        }),
      upsert: (values, options) =>
        query((table) => {
          checkOptions("upsert", options, ["onConflict", "ignoreDuplicates"]);
          const written = payload("upsert", values);
          if (written.columns.length === 0 && written.json !== "[]") throw unsupported("upsert() needs a column");
          return {
            ...target(table),
            verb: "upsert",
            payload: written,
            onConflict: options?.onConflict?.split(",").map((column) => parseName(column.trim(), "column")) ?? null,
            ignoreDuplicates: options?.ignoreDuplicates ?? false,
          };
        }),
      update: (values, ...rest: unknown[]) =>
        query((table) => {
          checkOptions("update", rest[0] as object | undefined, []);
          if (!isRecord(values)) throw unsupported("update() takes one set of values");
          return { ...target(table), verb: "update", payload: payload("update", values) };
        }),
      delete: (...rest: unknown[]) =>
        query((table) => {
          checkOptions("delete", rest[0] as object | undefined, []);
          return { ...target(table), verb: "delete" };
        }),
    };
  };
  const rpc = (name: string, args: Record<string, any> = {}, ...rest: unknown[]): DbQuery<any> =>
    new Query(session, () => {
      checkOptions("rpc", rest[0] as object | undefined, []);
      if (!isRecord(args)) throw unsupported("rpc() takes its arguments by name");
      return {
        call: { name: parseName(name, "function"), json: toJson(args, "the rpc() arguments"), keys: sentKeys(args) },
      };
    });
  return { from, rpc };
}
