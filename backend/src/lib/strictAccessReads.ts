import type { Db } from "./supabase";

/**
 * Access helpers intentionally fail closed on some query errors. Work that
 * records a refusal permanently needs to tell that outage apart from a real
 * one: a review would keep a misleading text-only result, and an upload would
 * end instead of retrying. Use this throwing read view only for authorization;
 * it keeps the same permission ladder and authenticated-email grants, without
 * changing other callers' behavior.
 */
export function strictAccessReads(db: Db): Db {
  type ReadBuilder = { throwOnError(): unknown };
  const client = db as unknown as {
    from(table: string): { select(...args: unknown[]): ReadBuilder };
    rpc(...args: unknown[]): ReadBuilder;
  };
  return Object.assign(Object.create(db), {
    from(table: string) {
      const query = client.from(table);
      const select = query.select.bind(query);
      query.select = (...args) => select(...args).throwOnError() as ReadBuilder;
      return query;
    },
    rpc: (...args: unknown[]) => client.rpc(...args).throwOnError(),
  }) as Db;
}
