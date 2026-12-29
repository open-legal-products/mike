import type { Catalog, Reference, Relation, Routine } from "./catalog";
import { CatalogMiss, StatementError, unsupported } from "./errors";
import { COMPARISONS, type ColumnPath, type Embed, type Filter, type SelectedColumn, type Selection } from "./grammar";

/**
 * Statements to SQL. The SQL has the shape PostgREST generates, because its
 * answers are what callers were written against:
 *
 * - Postgres builds the JSON of the answer (`json_agg`), so a timestamp keeps
 *   its microseconds and every type is spelled as PostgREST spells it.
 * - Postgres also reads the JSON of a payload, so one rule decides how a
 *   JavaScript value becomes a `jsonb`, `text[]` or `uuid`.
 *
 * It differs in where the types of a payload come from. PostgREST writes them
 * into the statement from its schema cache; here the statement names the table
 * (`json_populate_record(null::table, ...)`) and Postgres uses the types it has
 * now. Types from a cache would convert a value to what its column was before
 * a migration, and round it or cut it short without an error.
 *
 * Text reaches the SQL in two ways only: {@link quote} for a name that passed
 * the grammar or came from the catalog, and {@link Parameters.bind} for
 * everything else.
 */

/** Rows to write, as JSON text. */
export type Payload = {
  json: string;
  /** Every key any row has. A row without one of them stores NULL, not the column's default. */
  columns: string[];
  /** An array was given, so `json` is one. */
  many: boolean;
};

/** `one` for `single()`, `maybe` for `maybeSingle()`: the body is a row, not a list. */
export type Rows = "many" | "one" | "maybe";
type Target = { table: string; filters: Filter[]; returning: Selection | null; rows: Rows };
export type Ordering = { column: string; ascending: boolean; nullsFirst: boolean | null };
export type Statement =
  | {
      verb: "select";
      table: string;
      selection: Selection;
      filters: Filter[];
      order: Ordering[];
      limit: number | null;
      offset: number;
      count: boolean;
      head: boolean;
      rows: Rows;
    }
  | (Target & { verb: "insert"; payload: Payload })
  | (Target & { verb: "upsert"; payload: Payload; onConflict: string[] | null; ignoreDuplicates: boolean })
  | (Target & { verb: "update"; payload: Payload })
  | (Target & { verb: "delete" });
export type Call = { name: string; json: string; keys: string[] };

/**
 * One row comes back: `total` (every matching row, when counted), `returned`
 * (rows in the body, or written), `inserted` (upserts), and `body`.
 */
export type Compiled = {
  text: string;
  values: string[];
  /** A column the catalog does not have was named. Postgres words that refusal. */
  unknownColumn: string | null;
};

const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;
const qualified = (name: string): string => `"public".${quote(name)}`;
const list = (items: readonly string[]): string => items.join(", ");

/** The statement's bind parameters, and the first name the catalog did not have. */
class Parameters {
  readonly values: string[] = [];
  unknownColumn: string | null = null;
  bind(value: string): string {
    return `$${this.values.push(value)}`;
  }
  finish(text: string): Compiled {
    return { text, values: this.values, unknownColumn: this.unknownColumn };
  }
}

/** A table as the statement refers to it. */
class Source {
  constructor(
    readonly relation: Relation,
    readonly reference: string,
    private readonly parameters: Parameters,
  ) {}

  column(name: string): string {
    if (!this.relation.columns.has(name)) this.parameters.unknownColumn ??= `${this.relation.name}.${name}`;
    return `${this.reference}.${quote(name)}`;
  }

  selected(columns: readonly SelectedColumn[]): string {
    return list(columns.map((column) => (column.star ? `${this.reference}.*` : this.column(column.name))));
  }

  /** JSON keys are bound: `->` and `->>` take any text on their right. */
  path({ column, steps }: ColumnPath): string {
    return steps.reduce(
      (sql, step) => `${sql} ${step.text ? "->>" : "->"} ${this.parameters.bind(step.key)}::text`,
      this.column(column),
    );
  }

  /**
   * No text holds a NUL character, so nothing equals or resembles one that
   * does. PostgREST cuts such a value off at the NUL; either way it is no
   * error, and what people type into a search box can have one.
   */
  private unmatchable({ path }: Filter[number], value: string): boolean {
    return value.includes("\0") && path.steps.length === 0 && this.relation.columns.get(path.column) === "text";
  }

  private test(condition: Filter[number]): string {
    const value = (text: string) => this.parameters.bind(text);
    const path = this.path(condition.path);
    const left = condition.path.steps.length > 0 ? `(${path})` : path;
    if (condition.kind === "is") return `${left} IS ${condition.test}`;
    if (condition.kind === "in") {
      const values = condition.values.filter((item) => !this.unmatchable(condition, item));
      return `${left} = ANY (${value(arrayLiteral(values))})`;
    }
    const { operator } = condition;
    if ((operator === "eq" || operator === "ilike") && this.unmatchable(condition, condition.value)) return "FALSE";
    // PostgREST's wildcard, `%` being awkward in a URL.
    const operand = operator === "ilike" ? condition.value.replaceAll("*", "%") : condition.value;
    return `${left} ${COMPARISONS[operator]} ${value(operand)}`;
  }

  condition(condition: Filter[number]): string {
    const test = this.test(condition);
    return condition.negated ? `NOT (${test})` : test;
  }

  filter(filter: Filter): string {
    const conditions = filter.map((condition) => this.condition(condition));
    return conditions.length === 1 ? conditions[0] : `(${conditions.join(" OR ")})`;
  }
}

function arrayLiteral(values: readonly string[]): string {
  return `{${values.map((value) => `"${value.replace(/["\\]/g, "\\$&")}"`).join(",")}}`;
}

const where = (conditions: readonly string[]): string =>
  conditions.length > 0 ? ` WHERE ${conditions.join(" AND ")}` : "";

export function relationNamed(catalog: Catalog, name: string): Relation {
  const relation = catalog.relations.get(name);
  if (relation) return relation;
  throw new CatalogMiss(
    { code: "PGRST205", message: `Could not find the table 'public.${name}' in the schema cache` },
    404,
  );
}

/** The one foreign key between two tables, read in either direction. */
function relationship(catalog: Catalog, from: string, to: string): { reference: Reference; outgoing: boolean } {
  const found = catalog.references.flatMap((reference) => [
    ...(reference.from === from && reference.to === to ? [{ reference, outgoing: true }] : []),
    ...(reference.from === to && reference.to === from ? [{ reference, outgoing: false }] : []),
  ]);
  if (found.length === 0) {
    throw new CatalogMiss(
      {
        code: "PGRST200",
        message: `Could not find a relationship between '${from}' and '${to}' in the schema cache`,
        details: `Searched for a foreign key relationship between '${from}' and '${to}' in the schema 'public', but no matches were found.`,
      },
      400,
    );
  }
  if (found.length > 1) {
    throw new StatementError(
      {
        code: "PGRST201",
        message: `Could not embed because more than one relationship was found for '${from}' and '${to}'`,
      },
      300,
    );
  }
  return found[0];
}

/**
 * An embedded relation as a lateral join. `!inner` makes it an inner join, so
 * a parent whose related row does not satisfy the relation's filters is left
 * out altogether; lib/access.ts relies on that to refuse members of a deleted
 * organization.
 */
function embed(
  catalog: Catalog,
  parameters: Parameters,
  parent: Source,
  { relation: name, inner, columns }: Embed,
  position: number,
  filters: readonly Filter[],
): { selected: string; join: string } {
  const { reference, outgoing } = relationship(catalog, parent.relation.name, name);
  const related = new Source(relationNamed(catalog, name), quote(`${name}_${position}`), parameters);
  const [parentColumns, relatedColumns] = outgoing
    ? [reference.fromColumns, reference.toColumns]
    : [reference.toColumns, reference.fromColumns];
  const conditions = [
    ...filters.map((filter) => related.filter(filter)),
    ...relatedColumns.map((column, index) => `${related.column(column)} = ${parent.column(parentColumns[index])}`),
  ];
  const rows = `SELECT ${related.selected(columns)} FROM ${qualified(name)} AS ${related.reference}${where(conditions)}`;
  const alias = quote(`pgrst_embed_${position}`);
  const join = inner ? "INNER JOIN LATERAL" : "LEFT JOIN LATERAL";
  if (outgoing || reference.unique) {
    return {
      selected: `pg_catalog.row_to_json(${alias}.*)::jsonb AS ${quote(name)}`,
      join: ` ${join} (${rows}) AS ${alias} ON TRUE`,
    };
  }
  return {
    selected: `coalesce(${alias}."rows", '[]') AS ${quote(name)}`,
    join: ` ${join} (SELECT pg_catalog.json_agg("item")::jsonb AS "rows" FROM (${rows}) AS "item") AS ${alias} ON ${
      inner ? `${alias}."rows" IS NOT NULL` : "TRUE"
    }`,
  };
}

const unembedded = (relation: string): StatementError =>
  new StatementError(
    {
      code: "PGRST108",
      message: `'${relation}' is not an embedded resource in this request`,
      hint: `Verify that '${relation}' is included in the 'select' query parameter.`,
    },
    400,
  );

function selectSql(catalog: Catalog, statement: Extract<Statement, { verb: "select" }>): Compiled {
  const parameters = new Parameters();
  const table = new Source(relationNamed(catalog, statement.table), qualified(statement.table), parameters);
  const { columns, embeds } = statement.selection;
  const own: Filter[] = [];
  const related = new Map<string, Filter[]>(embeds.map(({ relation }) => [relation, []]));
  for (const filter of statement.filters) {
    const { relation } = filter[0].path;
    const group = relation === null ? own : related.get(relation);
    if (!group) throw unembedded(relation as string);
    group.push(filter);
  }
  const joined = embeds.map((each, index) =>
    embed(catalog, parameters, table, each, index + 1, related.get(each.relation) ?? []),
  );
  const matching = ` FROM ${table.reference}${joined.map(({ join }) => join).join("")}${where(
    own.map((filter) => table.filter(filter)),
  )}`;
  const selected = list([
    ...(columns.length > 0 ? [table.selected(columns)] : []),
    ...joined.map((each) => each.selected),
  ]);
  const order = statement.order.map(
    ({ column, ascending, nullsFirst }) =>
      `${table.column(column)} ${ascending ? "ASC" : "DESC"}${
        nullsFirst === null ? "" : nullsFirst ? " NULLS FIRST" : " NULLS LAST"
      }`,
  );
  const rows = [
    `SELECT ${selected}${matching}`,
    ...(order.length > 0 ? [`ORDER BY ${list(order)}`] : []),
    ...(statement.limit === null ? [] : [`LIMIT ${parameters.bind(String(statement.limit))}`]),
    ...(statement.offset === 0 ? [] : [`OFFSET ${parameters.bind(String(statement.offset))}`]),
  ].join(" ");
  const partial = statement.limit !== null || statement.offset !== 0;
  const total = partial ? `(SELECT pg_catalog.count(*)${matching})` : "pg_catalog.count(*)";
  return parameters.finish(
    `SELECT ${statement.count ? total : "NULL"} AS total, pg_catalog.count(*) AS returned, ${
      statement.head ? "NULL" : rowsBody(statement.rows)
    } AS body FROM (${rows}) AS pgrst_row`,
  );
}

const rowsBody = (rows: Rows): string =>
  rows === "many"
    ? "coalesce(pg_catalog.json_agg(pgrst_row), '[]')::text"
    : "(pg_catalog.json_agg(pgrst_row) -> 0)::text";

/** The payload as rows of the table it is for. */
function body(parameters: Parameters, table: string, { json, many }: Payload): string {
  const read = many ? "json_populate_recordset" : "json_populate_record";
  return `pg_catalog.${read}(null::${table}, ${parameters.bind(json)}::json) AS pgrst_body`;
}

function checkColumns(relation: Relation, columns: readonly string[]): void {
  const missing = columns.find((name) => !relation.columns.has(name));
  if (missing === undefined) return;
  throw new CatalogMiss(
    {
      code: "PGRST204",
      message: `Could not find the '${missing}' column of '${relation.name}' in the schema cache`,
    },
    400,
  );
}

/** How many rows an upsert inserted rather than updated, kept as PostgREST keeps it. */
const tally = (change: "+" | "-"): string =>
  `pg_catalog.set_config('pgrst.inserted', (coalesce(nullif(pg_catalog.current_setting('pgrst.inserted', true), '')::int, 0) ${change} 1)::text, true)`;

function writeSql(catalog: Catalog, statement: Exclude<Statement, { verb: "select" }>): Compiled {
  const parameters = new Parameters();
  const relation = relationNamed(catalog, statement.table);
  const table = new Source(relation, qualified(statement.table), parameters);
  const outside = statement.filters.find((filter) => filter[0].path.relation !== null);
  if (outside) throw unembedded(outside[0].path.relation as string);

  const returning = statement.returning ? table.selected(statement.returning.columns) : "1";
  const setsNothing = statement.verb === "update" && statement.payload.columns.length === 0;
  let write: string;
  if (statement.verb === "delete") {
    write = `DELETE FROM ${table.reference}`;
  } else if (setsNothing) {
    // No row is touched, so the filters do not matter. The table and what is
    // returned of it still have to be there, and readable.
    write = `SELECT ${returning} FROM ${table.reference} WHERE FALSE`;
  } else {
    const { payload } = statement;
    checkColumns(relation, payload.columns);
    const names = payload.columns.map(quote);
    const values = names.map((name) => `pgrst_body.${name}`);
    const source = () => body(parameters, table.reference, payload);
    if (statement.verb === "update") {
      write = `UPDATE ${table.reference} SET ${list(names.map((name, index) => `${name} = ${values[index]}`))} FROM ${source()}`;
    } else if (names.length === 0) {
      // No column to take from the payload, but still a row for each element.
      write = `INSERT INTO ${table.reference} ${
        payload.many ? `SELECT FROM pg_catalog.json_array_elements(${parameters.bind(payload.json)}::json)` : "DEFAULT VALUES"
      }`;
    } else {
      write = `INSERT INTO ${table.reference} (${list(names)}) SELECT ${list(values)} FROM ${source()}`;
      if (statement.verb === "upsert") {
        const target = statement.onConflict ?? relation.primaryKey;
        if (target.length === 0) throw unsupported(`upsert on ${statement.table} needs onConflict: it has no primary key`);
        // Looked up like any column; ON CONFLICT takes the bare name.
        for (const column of target) table.column(column);
        const conflict = `ON CONFLICT (${list(target.map(quote))})`;
        write += statement.ignoreDuplicates
          ? ` ${conflict} DO NOTHING`
          : ` WHERE ${tally("+")} <> '0' ${conflict} DO UPDATE SET ${list(
              names.map((name) => `${name} = EXCLUDED.${name}`),
            )} WHERE ${tally("-")} <> '-1'`;
      }
    }
  }
  // A chain that lost its filters would otherwise write every row of the table,
  // and this login may write them all. Supabase refuses the same statement, in
  // the same words (its `safeupdate` extension).
  if ((statement.verb === "update" || statement.verb === "delete") && !setsNothing && statement.filters.length === 0) {
    throw new StatementError({ code: "21000", message: `${statement.verb.toUpperCase()} requires a WHERE clause` }, 400);
  }
  if (!setsNothing) {
    write += `${where(statement.filters.map((filter) => table.filter(filter)))} RETURNING ${returning}`;
  }
  const inserted =
    statement.verb === "upsert" && !statement.ignoreDuplicates
      ? "nullif(pg_catalog.current_setting('pgrst.inserted', true), '')::int"
      : "NULL";
  return parameters.finish(
    `WITH pgrst_row AS (${write}) SELECT pg_catalog.count(*) AS returned, ${inserted} AS inserted, ${
      statement.returning ? rowsBody(statement.rows) : "NULL"
    } AS body FROM pgrst_row`,
  );
}

export function compileStatement(catalog: Catalog, statement: Statement): Compiled {
  return statement.verb === "select" ? selectSql(catalog, statement) : writeSql(catalog, statement);
}

/** The overload whose arguments fit the names given: all of the required ones and nothing unknown. */
function routineFor(catalog: Catalog, { name, keys }: Call): Routine {
  const given = new Set(keys);
  const fitting = (catalog.routines.get(name) ?? []).filter(
    (routine) =>
      routine.arguments.every((argument) => argument.optional || given.has(argument.name)) &&
      keys.every((key) => routine.arguments.some((argument) => argument.name === key)),
  );
  if (fitting.length === 1) return fitting[0];
  if (fitting.length > 1) {
    const signatures = fitting.map(
      (routine) =>
        `public.${name}(${list(routine.arguments.map((argument) => `${argument.name} => ${argument.type}`))})`,
    );
    throw new StatementError(
      {
        code: "PGRST203",
        message: `Could not choose the best candidate function between: ${list(signatures)}`,
        hint: "Try renaming the parameters or the function itself in the database so function overloading can be resolved",
      },
      300,
    );
  }
  const sorted = list([...keys].sort());
  const parameters = `parameter${keys.length === 1 ? "" : "s"} ${sorted}`;
  throw new CatalogMiss(
    {
      code: "PGRST202",
      message: `Could not find the function public.${name}${
        keys.length > 0 ? `(${sorted})` : " without parameters"
      } in the schema cache`,
      details: `Searched for the function public.${name} ${
        keys.length > 0
          ? `with ${parameters} or with a single unnamed json/jsonb parameter`
          : "without parameters or with a single unnamed json/jsonb parameter"
      }, but no matches were found in the schema cache.`,
    },
    404,
  );
}

export type CompiledCall = Compiled & Pick<Routine, "returns">;

/**
 * As {@link Compiled}, and `current`: whether the function is still the one in
 * the catalog. If not it is not called, because its arguments would be
 * converted to the old types and its result read in the old shape.
 */
export function compileCall(catalog: Catalog, call: Call): CompiledCall {
  const routine = routineFor(catalog, call);
  const given = routine.arguments.filter((argument) => call.keys.includes(argument.name));
  const parameters = new Parameters();
  const definitions = given.map(({ name, type }) => `${quote(name)} ${type}`);
  const source =
    given.length > 0
      ? `pg_catalog.json_to_record(${parameters.bind(call.json)}::json) AS pgrst_body(${list(definitions)})`
      : null;
  const invocation = `${qualified(call.name)}(${list(given.map(({ name }) => `${quote(name)} => pgrst_body.${quote(name)}`))})`;
  // Both sides are constants to the planner, which drops the call if they differ.
  const signature = `${qualified(call.name)}(${list(routine.arguments.map(({ type }) => type))})`;
  const current = `'${signature.replaceAll("'", "''")}'::pg_catalog.regprocedure::pg_catalog.oid = ${Number(routine.oid)}::pg_catalog.oid`;
  const rows =
    routine.returns === "row"
      ? `SELECT pgrst_call.* FROM ${source ? `${source}, LATERAL ` : ""}${invocation} AS pgrst_call WHERE ${current}`
      : `SELECT ${invocation} AS value${source ? ` FROM ${source}` : ""} WHERE ${current}`;
  const value = routine.returns === "row" ? "pgrst_row" : "pgrst_row.value";
  const result =
    routine.returns === "void"
      ? "NULL"
      : routine.many
        ? `coalesce(pg_catalog.json_agg(${value}), '[]')::text`
        : `(pg_catalog.json_agg(${value}) -> 0)::text`;
  // MATERIALIZED: the function runs once, however the planner would inline it.
  return {
    ...parameters.finish(
      `WITH pgrst_row AS MATERIALIZED (${rows}) SELECT ${current} AS current, pg_catalog.count(*) AS returned, ${result} AS body FROM pgrst_row`,
    ),
    returns: routine.returns,
  };
}
