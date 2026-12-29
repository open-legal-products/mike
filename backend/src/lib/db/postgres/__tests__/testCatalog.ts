import inventory from "../../../../../tools/db-surface-inventory.json";
import type { Catalog, Reference, Relation, Routine } from "../catalog";

export function catalogOf(
  relations: Record<string, { columns: Record<string, string>; primaryKey?: string[] }>,
  references: Reference[] = [],
  routines: (Omit<Routine, "oid"> & { oid?: string })[] = [],
): Catalog {
  const overloads = new Map<string, Routine[]>();
  for (const [index, routine] of routines.entries()) {
    overloads.set(routine.name, [...(overloads.get(routine.name) ?? []), { oid: String(501 + index), ...routine }]);
  }
  return {
    relations: new Map(
      Object.entries(relations).map(([name, { columns, primaryKey = ["id"] }]): [string, Relation] => [
        name,
        { name, columns: new Map(Object.entries(columns)), primaryKey },
      ]),
    ),
    references,
    routines: overloads,
  };
}

const to = (from: string, column: string, target: string, unique = false): Reference => ({
  from,
  fromColumns: [column],
  to: target,
  toColumns: ["id"],
  unique,
});

/** A few tables and functions of every shape the compiler distinguishes. */
export const CATALOG = catalogOf(
  {
    projects: { columns: { id: "uuid", name: "text", created_at: "timestamp with time zone", tags: "text[]", payload: "jsonb" } },
    organizations: { columns: { id: "uuid", deleted_at: "timestamp with time zone" } },
    org_members: { columns: { id: "uuid", org_id: "uuid", user_id: "uuid", role: "text" } },
    notes: { columns: { id: "uuid", project_id: "uuid", body: "text" } },
    links: { columns: { id: "uuid", first_id: "uuid", second_id: "uuid" } },
    shares: { columns: { chat_id: "uuid", email: "text", role: "text" }, primaryKey: ["chat_id", "email"] },
    keyless: { columns: { a: "integer" }, primaryKey: [] },
  },
  [
    to("org_members", "org_id", "organizations"),
    to("notes", "project_id", "projects"),
    to("links", "first_id", "projects"),
    to("links", "second_id", "projects"),
  ],
  [
    { name: "version", arguments: [], returns: "scalar", many: false },
    {
      name: "claim",
      arguments: [
        { name: "p_limit", type: "integer", optional: false },
        { name: "p_kinds", type: "text[]", optional: true },
      ],
      returns: "row",
      many: true,
    },
    { name: "touch", arguments: [{ name: "p_id", type: "uuid", optional: false }], returns: "void", many: false },
    { name: "either", arguments: [{ name: "a", type: "integer", optional: false }, { name: "b", type: "integer", optional: true }], returns: "scalar", many: false },
    { name: "either", arguments: [{ name: "a", type: "integer", optional: false }, { name: "c", type: "text", optional: true }], returns: "scalar", many: false },
  ],
);

/** Every select list the scan found, with its table: `["projects", "id, name"]`. */
export const SELECTS = inventory.selects.byTable.map((entry): [table: string, columns: string] => {
  const at = entry.indexOf(": ");
  return [entry.slice(0, at), entry.slice(at + 2)];
});

/** A catalog in which every table the backend reads has every column it names there. */
export function inventoryCatalog(): Catalog {
  const columns = new Map<string, Record<string, string>>([["(untraced)", {}]]);
  for (const table of Object.keys(inventory.tables)) columns.set(table, { id: "text", org_id: "text", user_id: "text" });
  const add = (table: string, list: string) => {
    for (const name of list.split(",")) if (name !== "*") (columns.get(table) as Record<string, string>)[name] = "text";
  };
  const embeds: [string, string][] = [];
  for (const [table, list] of SELECTS) {
    const compact = list.replace(/\s/g, "");
    for (const [, relation, inner] of compact.matchAll(/(\w+)(?:!inner)?\(([^)]*)\)/g)) {
      embeds.push([table, relation]);
      add(relation, inner);
    }
    add(table, compact.replace(/\w+(?:!inner)?\([^)]*\)/g, "id"));
  }
  const parents = new Set(embeds.map(([table, relation]) => `${table} ${relation}`));
  return catalogOf(
    Object.fromEntries([...columns].map(([name, each]) => [name, { columns: each }])),
    [...parents].map((pair) => to(pair.split(" ")[0], "org_id", pair.split(" ")[1])),
  );
}
