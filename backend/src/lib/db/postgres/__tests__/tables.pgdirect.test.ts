import { expect, it } from "vitest";
import inventory from "../../../../../tools/db-surface-inventory.json";
import { comparison, type Operation } from "./stack/compare";
import { id } from "./stack/seed";
import { describeStack } from "./stack/stack";

const TABLES = Object.keys(inventory.tables);

/** A job's claim is renewed through a helper that adds the filters (lib/dbq/runner.ts). */
const UNTRACED: Record<string, string> = { claimed_at: "db_jobs" };

/**
 * Select lists by table. The scan pairs every list a shared helper is given
 * with every table it is given, so some pairs name columns the table does not
 * have; those must be refused in the same words. Lists whose table it could
 * not trace belong to profile lookups, but for the one above.
 */
const SELECTS = new Map<string, string[]>(TABLES.map((table) => [table, []]));
for (const entry of inventory.selects.byTable) {
  const [table, columns] = entry.split(": ");
  SELECTS.get(table === "(untraced)" ? (UNTRACED[columns] ?? "user_profiles") : table)?.push(columns);
}

/** Times and ids, whose types other columns of the same tables cover. */
const EMPTY = [
  "chats.archived_at",
  "document_versions.deleted_at",
  "documents.archived_at",
  "library_folders.parent_folder_id",
  "memory_conversation_activity.deleted_at",
  "project_subfolders.parent_folder_id",
  "projects.archived_at",
  "skills.archived_at",
  "tabular_reviews.archived_at",
  "tabular_reviews.active_generation_id",
  "tabular_reviews.generation_lease_expires_at",
  "user_profiles.account_deletion_requested_at",
];

/** The filters used below, on a table known only at run time. */
type FilterBuilder = Record<"is" | "eq" | "lt" | "gt" | "order", (column: string, value?: string | null) => FilterBuilder> & {
  not(column: string, operator: "is", value: null): FilterBuilder;
};

describeStack("reads, through both drivers", () => {
  const both = comparison();
  const answered = new Set<string>();

  it.each(TABLES)("every row, column and select list of %s", async (table) => {
    const { data } = await both.ok((db) => db.from(table).select("*"));
    expect((data as unknown[]).length).toBeGreaterThan(0);
    for (const columns of SELECTS.get(table) ?? []) {
      const { error } = await both.same((db) => db.from(table).select(columns));
      if (error) expect(error.code).toBe("42703");
      else answered.add(columns);
    }
  });

  it("answered every select list the backend sends with rows", () => {
    const sent = new Set(inventory.selects.byTable.map((entry) => entry.split(": ")[1]));
    expect(sent.size).toBe(inventory.selects.distinct);
    expect([...sent].filter((columns) => !answered.has(columns))).toEqual([]);
  });

  it("compared a value, not only null, in every column but these", async () => {
    const empty: string[] = [];
    for (const table of TABLES) {
      const { data } = await both.stack.direct.from(table).select("*");
      const rows = data as Record<string, unknown>[];
      empty.push(
        ...Object.keys(rows[0])
          .filter((column) => rows.every((row) => row[column] === null))
          .map((column) => `${table}.${column}`),
      );
    }
    expect(empty).toEqual(EMPTY);
  });

  // The backend writes these and asks which rows have one, so the seed leaves
  // them out and each gets its value here.
  it.each(EMPTY)("a value in %s, written, filtered by and cleared", async (name) => {
    const [table, column] = name.split(".");
    const { data } = await both.stack.direct.from(table).select("*");
    const [row, other] = data as Record<string, string>[];
    const key = "id" in row ? "id" : "user_id" in row ? "user_id" : "conversation_id";
    const value = column === "parent_folder_id" ? other.id : column.endsWith("_id") ? id("users", 9) : "2026-03-04T05:06:07.123456+00:00";
    const written = await both.ok((db) => db.from(table).update({ [column]: value }).eq(key, row[key]).select(`${key}, ${column}`).single(), [table]);
    expect(written.data).toEqual({ [key]: row[key], [column]: value });

    const having = (narrow: (query: FilterBuilder) => FilterBuilder): Operation => (db) =>
      narrow(db.from(table).select(`${key}, ${column}`) as unknown as FilterBuilder).order(key) as unknown as ReturnType<Operation>;
    const found = async (narrow: (query: FilterBuilder) => FilterBuilder) => (await both.ok(having(narrow))).data as unknown[];
    expect(await found((query) => query.not(column, "is", null))).toHaveLength(1);
    expect(await found((query) => query.is(column, null))).toHaveLength((data as unknown[]).length - 1);
    expect(await found((query) => query.eq(column, value))).toHaveLength(1);
    if (value.startsWith("2026")) expect(await found((query) => query.lt(column, "2026-03-04T05:06:07.123457Z").gt(column, "2026-03-04T05:06:07.123455Z"))).toHaveLength(1);

    await both.ok((db) => db.from(table).update({ [column]: null }).eq(key, row[key]).eq(column, value), [table]);
    expect(await found((query) => query.not(column, "is", null))).toHaveLength(0);
  });
});
