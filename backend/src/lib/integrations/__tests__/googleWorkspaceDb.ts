import { randomUUID } from "node:crypto";
import type { Db } from "../../supabase";
import { connectorRpc } from "../../mcp/__tests__/connectorRpcFake";
type Row = Record<string, unknown>;
/** Query fake for service tests; transaction guarantees are tested in Postgres. */
export function workspaceDb() {
  const tables: Record<string, Row[]> = {
    user_google_workspace_tokens: [],
    google_workspace_oauth_states: [],
  };
  const failures = new Map<string, unknown>();
  const emulated = connectorRpc({
    table: (name) => tables[name],
    failure: (key) => failures.get(key),
  });
  const db = {
    from(table: string) {
      const rows = tables[table];
      let operation = "select";
      let patch: Row = {};
      let single = false;
      let limit = Infinity;
      const filters: ((r: Row) => boolean)[] = [];
      const query = {
        select() {
          return query;
        },
        eq(k: string, v: unknown) {
          filters.push((r) => r[k] === v);
          return query;
        },
        // Only the workspace filter (`org_id` eq/is) is used.
        filter(k: string, op: string, v: unknown) {
          filters.push((r) => (op === "is" ? (r[k] ?? null) === v : r[k] === v));
          return query;
        },
        neq(k: string, v: unknown) {
          filters.push((r) => r[k] !== v);
          return query;
        },
        gt(k: string, v: string) {
          filters.push((r) => String(r[k]) > v);
          return query;
        },
        lt(k: string, v: string) {
          filters.push((r) => String(r[k]) < v);
          return query;
        },
        limit(n: number) {
          limit = n;
          return query;
        },
        order() {
          return query;
        },
        maybeSingle() {
          single = true;
          return query;
        },
        single() {
          single = true;
          return query;
        },
        insert(v: Row) {
          operation = "insert";
          patch = v;
          return query;
        },
        update(v: Row) {
          operation = "update";
          patch = v;
          return query;
        },
        delete() {
          operation = "delete";
          return query;
        },
        then(
          resolve: (v: unknown) => unknown,
          reject?: (e: unknown) => unknown,
        ) {
          if (failures.has(`${table}:${operation}`))
            return Promise.resolve({
              data: null,
              error: failures.get(`${table}:${operation}`),
            }).then(resolve, reject);
          let found = rows
            .filter((r) => filters.every((f) => f(r)))
            .slice(0, limit);
          if (operation === "insert") {
            const row = {
              id: randomUUID(),
              created_at: new Date().toISOString(),
              ...patch,
            };
            rows.push(row);
            found = [row];
          }
          if (operation === "update")
            found.forEach((r) => Object.assign(r, patch));
          if (operation === "delete")
            found.forEach((r) => rows.splice(rows.indexOf(r), 1));
          return Promise.resolve({
            data: single ? (found[0] ?? null) : found,
            error: null,
          }).then(resolve, reject);
        },
      };
      return query;
    },
    async rpc(name: string, args: Row) {
      if (emulated.handles(name)) return emulated.call(name, args);
      if (failures.has(name)) return { data: null, error: failures.get(name) };
      const grants = tables.user_google_workspace_tokens,
        states = tables.google_workspace_oauth_states;
      if (name === "complete_google_workspace_oauth") {
        const state = states.find(
          (s) =>
            s.state_hash === args.p_state_hash &&
            s.provider === args.p_provider &&
            String(s.expires_at) > new Date().toISOString(),
        );
        if (!state) return { data: false, error: null };
        states.splice(states.indexOf(state), 1);
        const prior = grants.find(
          (g) =>
            g.user_id === state.user_id &&
            (g.org_id ?? null) === (state.org_id ?? null) &&
            g.provider === state.provider,
        );
        if (prior) grants.splice(grants.indexOf(prior), 1);
        const tokens = args.p_tokens as Row;
        // Reconnecting keeps the user's connector settings.
        grants.push({
          enabled: prior?.enabled ?? true,
          require_write_approval: prior?.require_write_approval ?? true,
          read_only: prior?.read_only ?? false,
          disabled_tools: prior?.disabled_tools ?? [],
          ...tokens,
          // The database function sets this on every (re)connect.
          updated_at: new Date().toISOString(),
          user_id: state.user_id,
          org_id: state.org_id ?? null,
          provider: state.provider,
          write_enabled: tokens.write_enabled === true,
          grant_id: randomUUID(),
        });
        return { data: true, error: null };
      }
      if (name === "disconnect_google_workspace") {
        for (const rows of [grants, states])
          for (const r of [...rows])
            if (
              r.user_id === args.p_user_id &&
              (r.org_id ?? null) === (args.p_org_id ?? null) &&
              r.provider === args.p_provider
            )
              rows.splice(rows.indexOf(r), 1);
        return { data: null, error: null };
      }
      throw new Error(`Unexpected RPC ${name}`);
    },
  } as unknown as Db;
  return { db, tables, failures };
}
