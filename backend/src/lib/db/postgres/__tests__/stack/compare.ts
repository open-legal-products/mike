import { afterAll, beforeAll, expect } from "vitest";
import type { Db, DbResponse } from "../../../types";
import { Pairing } from "./snapshot";
import { allTables, answerOf, openStack, rowsOf, type Answer, type Stack } from "./stack";

export type Operation = (db: Db) => PromiseLike<DbResponse<any>>;

/** One stack for a suite, and the comparison of the two drivers on it. */
export function comparison() {
  let stack: Stack;
  const pairing = new Pairing();
  beforeAll(async () => {
    stack = await openStack();
  }, 120_000);
  afterAll(async () => {
    await stack?.close();
  });

  /** On PostgREST's database and then on the direct driver's, timed: a clock moves on between the two. */
  async function each<T>(run: (side: "rest" | "direct") => PromiseLike<T>): Promise<{ rest: T; direct: T }> {
    const started = performance.now();
    const rest = await run("rest");
    const direct = await run("direct");
    pairing.ran(performance.now() - started);
    return { rest, direct };
  }
  /** Run it through both drivers: same answer, down to the order of its keys, then the same rows in `tables`. */
  async function same(operation: Operation, tables: readonly string[] = []): Promise<Answer> {
    const { rest, direct } = await each(async (side) => answerOf(await operation(stack[side])));
    const alike = pairing.answer(rest, direct);
    expect(alike).toEqual(rest);
    expect(JSON.stringify(alike)).toBe(JSON.stringify(rest));
    await sameRows(tables);
    return direct;
  }
  async function sameRows(tables: readonly string[]): Promise<void> {
    const { rest, direct } = pairing.rows(await rowsOf(stack.owners.rest, tables), await rowsOf(stack.owners.direct, tables));
    expect(direct).toEqual(rest);
  }
  return {
    get stack() {
      return stack;
    },
    same,
    sameRows,
    /** The same SQL on both, as the owner. */
    prepare: (sql: string) => each((side) => stack.owners[side].query(sql)),
    /** The two databases hold the same rows, in every table. */
    async sameEverywhere(): Promise<void> {
      const tables = await allTables(stack.owners.direct);
      expect(tables.length).toBeGreaterThan(78);
      await sameRows(tables);
    },
    /** {@link same}, for an operation that must succeed: two equal refusals prove little. */
    async ok(operation: Operation, tables?: readonly string[]): Promise<Answer> {
      const answer = await same(operation, tables);
      expect(answer.error).toBeNull();
      return answer;
    },
    /** {@link same}, for an operation that must be refused with this code. */
    async refused(code: string, operation: Operation, tables?: readonly string[]): Promise<Answer> {
      const answer = await same(operation, tables);
      expect(answer.error?.code).toBe(code);
      return answer;
    },
  };
}
