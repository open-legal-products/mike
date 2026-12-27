import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

// Every review row is readable here; the access suites own that rule.
vi.mock("../../../modules/tabular/tabular.service", () => ({
    loadReviewRows: async (db: any, reviewId: string) =>
        (await db.from("tabular_review_rows").select("*").eq("review_id", reviewId)).data ?? [],
    filterReadableReviewRows: async (_db: unknown, rows: unknown[]) => ({
        rows,
        readableDocumentIds: new Set<string>(),
    }),
}));
import {
    buildUserAccountExport,
    buildUserChatsExport,
    buildUserLibraryExport,
    buildUserPlaybooksExport,
    buildUserProjectsExport,
    buildUserSkillsExport,
    buildUserTabularReviewsExport,
} from "../buildJsonExport";
import { USER_DATA_INVENTORY, type InventoryExport } from "../userDataInventory";
import { makeExportDb } from "./exportDb.fixture";
import { email, userId, workspaceTables } from "./workspaceTables.fixture";

const SCHEMA = readFileSync(path.resolve(__dirname, "../../../../schema.sql"), "utf8");

type ForeignKey = { target: string; cascade: boolean };
type TableShape = { columns: Set<string>; foreignKeys: ForeignKey[] };

/** schema.sql without comments, so a commented-out column never counts. */
function stripComments(sql: string): string {
    return sql.replace(/--[^\n]*/g, "");
}

function qualified(name: string): string {
    const bare = name.replace(/"/g, "").toLowerCase();
    return bare.includes(".") ? bare : `public.${bare}`;
}

/** Split on commas outside parentheses. */
function topLevelParts(body: string): string[] {
    const parts: string[] = [];
    let depth = 0;
    let start = 0;
    for (let index = 0; index < body.length; index += 1) {
        const char = body[index];
        if (char === "(") depth += 1;
        else if (char === ")") depth -= 1;
        else if (char === "," && depth === 0) {
            parts.push(body.slice(start, index));
            start = index + 1;
        }
    }
    parts.push(body.slice(start));
    return parts.map((part) => part.trim()).filter(Boolean);
}

const NOT_A_COLUMN = new Set(["constraint", "primary", "unique", "check", "foreign", "exclude", "like"]);

/** One column or table constraint: what it names and what it references. */
function readDefinition(shape: TableShape, definition: string) {
    const first = definition.split(/\s+/)[0]?.replace(/"/g, "").toLowerCase();
    if (first && !NOT_A_COLUMN.has(first)) shape.columns.add(first);
    for (const match of definition.matchAll(/references\s+([\w."]+)/gi)) {
        const after = definition.slice((match.index ?? 0) + match[0].length);
        shape.foreignKeys.push({
            target: qualified(match[1]),
            cascade: /^\s*(\([^)]*\))?[^,]*?on\s+delete\s+cascade/i.test(after),
        });
    }
}

/** Every table in schema.sql: its columns and foreign keys. */
function parseSchema(sql: string): Map<string, TableShape> {
    const text = stripComments(sql);
    const tables = new Map<string, TableShape>();
    const shapeOf = (name: string) => {
        const key = qualified(name);
        let shape = tables.get(key);
        if (!shape) {
            shape = { columns: new Set(), foreignKeys: [] };
            tables.set(key, shape);
        }
        return shape;
    };
    for (const match of text.matchAll(/create\s+table\s+(?:if\s+not\s+exists\s+)?([\w."]+)\s*\(/gi)) {
        const shape = shapeOf(match[1]);
        let depth = 1;
        let index = (match.index ?? 0) + match[0].length;
        const start = index;
        while (depth > 0 && index < text.length) {
            if (text[index] === "(") depth += 1;
            else if (text[index] === ")") depth -= 1;
            index += 1;
        }
        for (const part of topLevelParts(text.slice(start, index - 1))) readDefinition(shape, part);
    }
    for (const match of text.matchAll(/alter\s+table\s+(?:only\s+)?(?:if\s+exists\s+)?([\w."]+)\s+([^;]*);/gi)) {
        if (!tables.has(qualified(match[1]))) continue;
        const shape = shapeOf(match[1]);
        for (const action of topLevelParts(match[2])) {
            const column = action.match(/^add\s+column\s+(?:if\s+not\s+exists\s+)?(.*)$/is);
            if (column) readDefinition(shape, column[1]);
            else if (/^add\s+constraint/i.test(action) || /^add\s+foreign/i.test(action))
                readDefinition(shape, action.replace(/^add\s+/i, "constraint "));
        }
    }
    return tables;
}

/** A column that says whose the row is. */
function isOwnershipColumn(column: string): boolean {
    return /(^|_)user_id$/.test(column) || ["created_by", "owner_id", "saved_by"].includes(column);
}

/**
 * The tables that hold a person's data: those with a user column or a
 * foreign key to auth.users, and every table that references one of them.
 */
function userDataTables(tables: Map<string, TableShape>): Set<string> {
    const owned = new Set<string>();
    for (const [name, shape] of tables) {
        if ([...shape.columns].some(isOwnershipColumn) || shape.foreignKeys.some((key) => key.target === "auth.users"))
            owned.add(name);
    }
    for (let changed = true; changed; ) {
        changed = false;
        for (const [name, shape] of tables) {
            if (owned.has(name)) continue;
            if (shape.foreignKeys.some((key) => owned.has(key.target))) {
                owned.add(name);
                changed = true;
            }
        }
    }
    return owned;
}

const tables = parseSchema(SCHEMA);

describe("user data inventory", () => {
    it("parses schema.sql", () => {
        // A parser that silently found nothing would pass everything below.
        expect(tables.size).toBeGreaterThan(70);
        expect(tables.get("public.chat_subagent_runs")?.foreignKeys).toContainEqual({
            target: "public.chats",
            cascade: true,
        });
    });

    it("classifies every table that holds a person's data", () => {
        const classified = new Set(USER_DATA_INVENTORY.map((entry) => entry.table));
        const missing = [...userDataTables(tables)].filter((table) => !classified.has(table)).sort();
        // Add each table to userDataInventory.ts: which
        // export carries it, what deletes it, or why it is left out.
        expect(missing).toEqual([]);
    });

    it("classifies each table once, and only tables that exist", () => {
        const names = USER_DATA_INVENTORY.map((entry) => entry.table);
        expect(names.filter((name, index) => names.indexOf(name) !== index)).toEqual([]);
        expect(names.filter((name) => !tables.has(name))).toEqual([]);
    });

    it("gives a reason for everything left out", () => {
        for (const entry of USER_DATA_INVENTORY) {
            if ("excluded" in entry.exported) expect(entry.exported.excluded.length, entry.table).toBeGreaterThan(20);
            if ("kept" in entry.deleted) expect(entry.deleted.kept.length, entry.table).toBeGreaterThan(20);
            for (const [column, archived] of Object.entries(entry.files ?? {})) {
                expect(tables.get(entry.table)?.columns.has(column), `${entry.table}.${column}`).toBe(true);
                if (archived !== true) expect(archived.length, `${entry.table}.${column}`).toBeGreaterThan(20);
            }
        }
    });

    it("names secret columns that exist", () => {
        for (const entry of USER_DATA_INVENTORY) {
            if (!("in" in entry.exported)) continue;
            for (const column of entry.exported.secretColumns ?? [])
                expect(tables.get(entry.table)?.columns.has(column), `${entry.table}.${column}`).toBe(true);
        }
    });

    it("deletes by cascade only where schema.sql cascades", () => {
        for (const entry of USER_DATA_INVENTORY) {
            if (!("cascadeFrom" in entry.deleted)) continue;
            const parent = entry.deleted.cascadeFrom;
            expect(
                tables.get(entry.table)?.foreignKeys.some((key) => key.target === parent && key.cascade),
                `${entry.table} cascades from ${parent}`,
            ).toBe(true);
        }
    });

    it("exports each table from the exports it names", async () => {
        type Builder = (db: any, userId: string, email: string, orgId: null) => Promise<unknown>;
        const builders: Partial<Record<InventoryExport, Builder>> = {
            account: buildUserAccountExport,
            chats: buildUserChatsExport,
            "tabular-reviews": buildUserTabularReviewsExport,
            projects: buildUserProjectsExport,
            library: buildUserLibraryExport,
            playbooks: buildUserPlaybooksExport,
            skills: buildUserSkillsExport,
        };
        const read = new Map<InventoryExport, Set<string>>();
        for (const [type, build] of Object.entries(builders) as [InventoryExport, Builder][]) {
            const { db, touched } = makeExportDb(workspaceTables());
            await build(db, userId, email, null);
            read.set(type, touched);
        }
        const unread: string[] = [];
        for (const entry of USER_DATA_INVENTORY) {
            if (!("in" in entry.exported)) continue;
            for (const type of entry.exported.in) {
                // The memory ZIP has its own suite (lib/memory).
                if (type === "memory-zip") continue;
                if (!read.get(type)?.has(entry.table.replace(/^public\./, "")))
                    unread.push(`${entry.table} in ${type}`);
            }
        }
        expect(unread).toEqual([]);
    });
});
