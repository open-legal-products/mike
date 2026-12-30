/**
 * The data handle every service function takes: tables through a chainable
 * query builder, and database functions by name. Nothing else. Auth, storage
 * and realtime are separate seams (`lib/auth/`, `lib/storage.ts`), so a
 * driver only has to reach a Postgres database.
 *
 * The builder keeps the names and semantics of supabase-js, which is the
 * first driver, but declares only what this backend uses. The committed
 * inventory (`backend/tools/db-surface-inventory.md`) lists every use; add a
 * method here only together with an implementation in every driver.
 *
 * There are no generated table types, so column values are `any`; the column
 * names of a literal select list, and a missing row, are still checked.
 */

/**
 * A refused statement. `code` is a SQLSTATE raised by Postgres or a PostgREST
 * code (`PGRST116` more or fewer rows than one, `PGRST202` no such function,
 * `PGRST204` / `PGRST205` no such column / table). Callers branch on both, and
 * a few on the wording of `message`.
 */
export interface DbError extends Error {
  code: string;
  details: string;
  hint: string;
}

/** `status` is the HTTP status of the answer, which tells a gateway failure from a refusal. */
export type DbResponse<T> =
  | { data: T; error: null; count: number | null; status: number }
  | { data: null; error: DbError; count: null; status: number };

type Space = " " | "\n" | "\t" | "\r";
type Trim<S extends string> = S extends `${Space}${infer Rest}`
  ? Trim<Rest>
  : S extends `${infer Rest}${Space}`
    ? Trim<Rest>
    : S;
type ColumnNames<S extends string> = S extends `${infer First},${infer Rest}`
  ? Trim<First> | ColumnNames<Rest>
  : Trim<S>;

/**
 * A row of `select("id, name")`: `{ id: any; name: any }`. A list built at run
 * time, `*`, and anything with an embed, alias, cast or JSON path is `any`.
 */
export type DbRow<Columns extends string> = string extends Columns
  ? any
  : Columns extends `${string}${"*" | "(" | ":" | ">"}${string}`
    ? any
    : { [Name in ColumnNames<Columns>]: any };

type RowOf<T> = T extends readonly (infer Row)[] ? Row : T;

/** What a write accepts: columns by name, sent as given. */
export type DbValues = Record<string, any>;

export type DbCountOptions = {
  /** Also count every row the filters match, ignoring `limit` and `range`. */
  count?: "exact";
  /** Return the count without the rows. */
  head?: boolean;
};

export type DbUpsertOptions = {
  /** Comma-separated columns of the unique constraint to conflict on. */
  onConflict?: string;
  /** Leave the existing row as it is instead of overwriting it. */
  ignoreDuplicates?: boolean;
};

export type DbOrderOptions = { ascending?: boolean; nullsFirst?: boolean };

/** A finished statement. It runs when awaited and resolves with its response. */
export type DbResult<T> = PromiseLike<DbResponse<T>>;

/**
 * A statement that can still be narrowed. Awaiting it runs it; a failure
 * resolves as `error` rather than rejecting, unless `throwOnError` was asked
 * for. Columns may name a JSON path (`payload->>userId`) or a column of an
 * embedded relation (`organizations.deleted_at`).
 */
export interface DbQuery<T> extends DbResult<T> {
  /** After a write: return the written rows. Without it a write resolves with `data: null`. */
  select<Columns extends string>(columns: Columns): DbQuery<DbRow<Columns>[]>;

  eq(column: string, value: any): this;
  neq(column: string, value: any): this;
  gt(column: string, value: any): this;
  gte(column: string, value: any): this;
  lt(column: string, value: any): this;
  lte(column: string, value: any): this;
  ilike(column: string, pattern: string): this;
  is(column: string, value: boolean | null): this;
  in(column: string, values: readonly any[]): this;
  not(column: string, operator: string, value: any): this;
  filter(column: string, operator: string, value: any): this;
  /** Alternatives in PostgREST syntax: `a.is.null,a.lt.2026-01-01`. */
  or(filters: string): this;

  order(column: string, options?: DbOrderOptions): this;
  limit(count: number): this;
  /** Rows `from` to `to`, both inclusive and counted from zero. */
  range(from: number, to: number): this;

  /** Exactly one row; any other number is a `PGRST116` error. */
  single(): DbResult<RowOf<T>>;
  /** One row or `null`; more than one is a `PGRST116` error. */
  maybeSingle(): DbResult<RowOf<T> | null>;
  /** Reject with the {@link DbError} instead of resolving with it. */
  throwOnError(): this;
}

export interface DbTable {
  /** `columns` may embed a related table: `role, organizations!inner(id)`. */
  select<Columns extends string>(columns: Columns, options?: DbCountOptions): DbQuery<DbRow<Columns>[]>;
  insert(values: DbValues | DbValues[]): DbQuery<null>;
  update(values: DbValues): DbQuery<null>;
  upsert(values: DbValues | DbValues[], options?: DbUpsertOptions): DbQuery<null>;
  delete(): DbQuery<null>;
}

export interface Db {
  from(table: string): DbTable;
  /** Call a function in `public` with named arguments. */
  rpc(name: string, args?: Record<string, any>): DbQuery<any>;
}

/**
 * The one row a function that returns rows gave, or null for none: what
 * `.maybeSingle()` is on a table. The direct driver's builder takes that
 * after `from()` only, so a call says it this way on either driver.
 */
export async function firstRow<T = unknown>(
  call: PromiseLike<{ data: unknown; error: DbError | null }>,
): Promise<{ data: T | null; error: DbError | null }> {
  const { data, error } = await call;
  if (error) return { data: null, error };
  return { data: ((Array.isArray(data) ? data[0] : data) ?? null) as T | null, error: null };
}
