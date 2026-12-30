import type { Db } from "../types";
import { connectorRpc } from "./connectorRpcFake";

type Row = Record<string, unknown>;
type Filter = (row: Row) => boolean;

/**
 * In-memory stand-in for the handful of Supabase query chains the MCP OAuth
 * flow uses (select/eq/gt/maybeSingle/single, insert, upsert, update, delete),
 * so a test can drive the real flow end to end and inspect what was written.
 */
export function makeFakeOAuthDb(seed: Record<string, Row[]> = {}) {
    const tables: Record<string, Row[]> = {};
    for (const [name, rows] of Object.entries(seed)) {
        tables[name] = rows.map((row) => ({ ...row }));
    }
    const table = (name: string) => (tables[name] ??= []);

    function query(name: string) {
        const filters: Filter[] = [];
        let action: "select" | "update" | "delete" = "select";
        let patch: Row = {};
        const matching = () => table(name).filter((row) => filters.every((f) => f(row)));
        const run = () => {
            if (action === "update") {
                for (const row of matching()) Object.assign(row, patch);
            } else if (action === "delete") {
                const keep = table(name).filter((row) => !filters.every((f) => f(row)));
                tables[name] = keep;
            }
            return { data: null, error: null };
        };
        const builder = {
            select: () => builder,
            eq(column: string, value: unknown) {
                filters.push((row) => row[column] === value);
                return builder;
            },
            gt(column: string, value: unknown) {
                filters.push((row) => String(row[column]) > String(value));
                return builder;
            },
            update(values: Row) {
                action = "update";
                patch = values;
                return builder;
            },
            delete() {
                action = "delete";
                return builder;
            },
            async maybeSingle() {
                const rows = matching();
                return { data: rows[0] ?? null, error: null };
            },
            async single() {
                const rows = matching();
                return rows[0]
                    ? { data: rows[0], error: null }
                    : { data: null, error: new Error(`no ${name} row`) };
            },
            then(resolve: (value: unknown) => unknown, reject?: (e: unknown) => unknown) {
                return Promise.resolve(run()).then(resolve, reject);
            },
        };
        return builder;
    }

    const emulated = connectorRpc({ table });
    const db = {
        rpc: (name: string, args: Row) => emulated.call(name, args),
        from(name: string) {
            const base = query(name);
            return {
                ...base,
                select: () => base,
                update: (values: Row) => base.update(values),
                delete: () => base.delete(),
                async insert(row: Row) {
                    table(name).push({ id: `${name}-${table(name).length + 1}`, ...row });
                    return { error: null };
                },
                async upsert(row: Row, options?: { onConflict?: string }) {
                    const key = options?.onConflict;
                    const existing = key
                        ? table(name).find((r) => r[key] === row[key])
                        : undefined;
                    if (existing) Object.assign(existing, row);
                    else table(name).push({ ...row });
                    return { error: null };
                },
            };
        },
    } as unknown as Db;
    return { db, tables, table };
}
