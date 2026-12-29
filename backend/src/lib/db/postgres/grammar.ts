import { unsupported } from "./errors";

/**
 * The PostgREST strings callers pass to the builder, parsed. Nothing here
 * produces SQL: the compiler receives names and values, looks the names up in
 * the catalog, quotes them, and binds the values.
 *
 * Only what this backend uses is accepted
 * (`backend/tools/db-surface-inventory.md`). Aliases, casts, aggregates,
 * nested embeds and `and()`/`or()` groups are PostgREST features too, but
 * guessing at one would be worse than refusing it.
 */

/** Longer than any list this backend writes, and short enough to refuse abuse early. */
const MAX_TEXT = 16_384;
/** Postgres truncates longer names, which would make two of them one. */
const MAX_NAME = 63;
const NAME = /^[A-Za-z_][A-Za-z0-9_$]*$/;

const shown = (value: string): string => JSON.stringify(value.length > 80 ? `${value.slice(0, 80)}...` : value);

export function parseName(value: unknown, what: string): string {
  if (typeof value !== "string" || value.length > MAX_NAME || !NAME.test(value)) {
    throw unsupported(`${shown(String(value))} is not a valid ${what} name`);
  }
  return value;
}

function bounded(value: unknown, what: string): string {
  if (typeof value !== "string") throw unsupported(`${what} must be a string`);
  if (value.length > MAX_TEXT) throw unsupported(`${what} is too long`);
  return value;
}

/** `*` is `{ star: true }`; anything else is a column name. */
export type SelectedColumn = { star: true } | { star?: false; name: string };
export type Embed = { relation: string; inner: boolean; columns: SelectedColumn[] };
export type Selection = { columns: SelectedColumn[]; embeds: Embed[] };

const parseColumn = (item: string): SelectedColumn =>
  item === "*" ? { star: true } : { name: parseName(item, "column") };

/** `id, name, organizations!inner(id)`. Whitespace is not significant, as in supabase-js. */
export function parseSelect(list: unknown): Selection {
  const source = bounded(list, "select list").replace(/\s/g, "");
  if (source === "") throw unsupported("select list is empty");
  const selection: Selection = { columns: [], embeds: [] };
  let rest = source;
  for (;;) {
    const embed = /^([^,()!]+)(!inner)?\(([^()]*)\)/.exec(rest);
    if (embed) {
      const relation = parseName(embed[1], "relation");
      if (selection.embeds.some((other) => other.relation === relation)) {
        throw unsupported(`select list embeds ${shown(relation)} twice`);
      }
      selection.embeds.push({
        relation,
        inner: embed[2] !== undefined,
        columns: embed[3].split(",").map(parseColumn),
      });
      rest = rest.slice(embed[0].length);
    } else {
      const item = /^[^,()]*/.exec(rest)?.[0] ?? "";
      selection.columns.push(parseColumn(item));
      rest = rest.slice(item.length);
    }
    if (rest === "") return selection;
    if (rest[0] !== ",") throw unsupported(`failed to parse select list at ${shown(rest)}`);
    rest = rest.slice(1);
  }
}

/** A filtered column: `id`, `payload->base->>userId`, or `organizations.deleted_at`. */
export type ColumnPath = {
  relation: string | null;
  column: string;
  /** `text` is `->>`. Only the last step can be, since it yields text. */
  steps: { key: string; text: boolean }[];
};

export function parseColumnPath(value: unknown): ColumnPath {
  const source = bounded(value, "filter column");
  const [head, ...tail] = source.split("->");
  const names = head.split(".");
  if (names.length > 2) throw unsupported(`${shown(source)} is not a valid filter column`);
  const column = parseName(names[names.length - 1], "column");
  const relation = names.length === 2 ? parseName(names[0], "relation") : null;
  const steps = tail.map((step, index) => {
    const text = step.startsWith(">");
    if (text && index !== tail.length - 1) throw unsupported(`${shown(source)} reads into text`);
    return { key: parseName(text ? step.slice(1) : step, "JSON key"), text };
  });
  if (relation && steps.length > 0) throw unsupported(`${shown(source)} is not a valid filter column`);
  return { relation, column, steps };
}

export const COMPARISONS = {
  eq: "=",
  neq: "<>",
  gt: ">",
  gte: ">=",
  lt: "<",
  lte: "<=",
  ilike: "ILIKE",
} as const;
export type Comparison = keyof typeof COMPARISONS;

const TESTS = {
  null: "NULL",
  not_null: "NOT NULL",
  true: "TRUE",
  false: "FALSE",
  unknown: "UNKNOWN",
} as const;
export type Test = (typeof TESTS)[keyof typeof TESTS];

export type Condition = { path: ColumnPath; negated: boolean } & (
  | { kind: "compare"; operator: Comparison; value: string }
  | { kind: "is"; test: Test }
  | { kind: "in"; values: string[] }
);
/** One filter: all of a statement's filters must hold, and any one condition of a filter suffices. */
export type Filter = Condition[];

/** A comparison by operator name, with the value spelled as supabase-js puts it in a URL. */
export function parseCondition(column: unknown, operator: string, value: unknown, negated = false): Condition {
  const path = parseColumnPath(column);
  if (operator === "is") {
    const word = String(value).toLowerCase();
    if (!Object.hasOwn(TESTS, word)) throw unsupported(`"is" does not accept ${shown(String(value))}`);
    return { path, negated, kind: "is", test: TESTS[word as keyof typeof TESTS] };
  }
  if (!Object.hasOwn(COMPARISONS, operator)) {
    throw unsupported(`filter operator ${shown(String(operator))} is not supported`);
  }
  return { path, negated, kind: "compare", operator: operator as Comparison, value: String(value) };
}

/** A list of nothing but the empty string is spelled like the empty list in a URL, and matches nothing. */
export function parseMembership(column: unknown, values: unknown): Condition {
  if (!Array.isArray(values)) throw unsupported('"in" needs an array of values');
  const words = values.map(String);
  return { path: parseColumnPath(column), negated: false, kind: "in", values: words.some((word) => word !== "") ? words : [] };
}

/** `last_used_at.is.null,last_used_at.lt.2026-01-01`. A value holding `,()"\` must be double-quoted. */
export function parseAlternatives(filters: unknown): Filter {
  const source = bounded(filters, "or() filter");
  const conditions: Condition[] = [];
  let rest = source;
  for (;;) {
    const term = /^([^.,()"\\]+)\.([^.,()"\\]+)\.(?:"((?:[^"\\]|\\.)*)"|([^,()"\\]*))(?=,|$)/s.exec(rest);
    if (!term) throw unsupported(`failed to parse or() filter at ${shown(rest)}`);
    const [matched, column, operator, quoted, bare] = term;
    conditions.push(parseCondition(column, operator, quoted?.replace(/\\(.)/gs, "$1") ?? bare));
    rest = rest.slice(matched.length);
    if (rest === "") return conditions;
    rest = rest.slice(1);
  }
}
