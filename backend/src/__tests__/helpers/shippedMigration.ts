import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const MIGRATIONS = resolve(__dirname, "../../../migrations");

// 20261210_02 renamed workflows to skills throughout the database: tables,
// columns, functions, constraints and the stored values that name the kind.
// Every migration before it is immutable and still says "workflow", while
// schema.sql and any database built from it say "skill".
const RENAME = "20261210_02_rename_workflows_to_skills.sql";

/**
 * A shipped migration's text in the names the schema uses today.
 *
 * Tests that compare a migration with schema.sql, or replay one over a
 * database built from schema.sql, read it through here: an older file would
 * otherwise address tables that no longer exist under those names. The file
 * on disk is never changed, and a migration from the rename onwards is
 * returned as written.
 */
export function shippedMigration(name: string): string {
    const sql = readFileSync(resolve(MIGRATIONS, name), "utf8");
    return name < RENAME ? inCurrentNames(sql) : sql;
}

/** Pre-rename SQL, or one identifier from it, in today's names. */
export function inCurrentNames(sql: string): string {
    return sql
        .replace(/workflow/g, "skill")
        .replace(/Workflow/g, "Skill")
        .replace(/WORKFLOW/g, "SKILL");
}
