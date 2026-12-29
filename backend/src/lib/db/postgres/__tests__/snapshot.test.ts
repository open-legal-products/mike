import { describe, expect, it } from "vitest";
import { id } from "./stack/seed";
import { Pairing, type Rows } from "./stack/snapshot";

/** ./stack/snapshot.ts itself: what it lets the two databases differ in, and what it must not. */
const uuid = (digit: string): string => `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`;
const [A, B, C, D, a, b, c, d] = ["a", "b", "c", "d", "1", "2", "3", "4"].map(uuid);
const T = "2026-12-21T10:00:00.123456+00:00";
/** 2 ms later: the other database's clock, a statement on. */
const T2 = "2026-12-21T10:00:00.125456+00:00";

function pairing(ms = 5): Pairing {
  const fresh = new Pairing();
  fresh.ran(ms);
  return fresh;
}
function compare(rest: Rows, direct: Rows, pairs = pairing()): boolean {
  const answer = pairs.rows(rest, direct);
  return JSON.stringify(answer.rest) === JSON.stringify(answer.direct);
}

describe("rows", () => {
  const parents = (first: string, second: string) => [{ id: first, title: "First" }, { id: second, title: "Second" }];
  const family = (first: string, second: string, childOf = [first, second]) => ({
    chats: parents(first, second),
    chat_messages: childOf.map((chat_id, index) => ({ id: uuid(String(index + (first === A ? 5 : 7))), chat_id, content: "hello" })),
  });

  it("are alike when only ids differ, in any order", () => {
    const direct = family(a, b);
    direct.chats.reverse();
    direct.chat_messages.reverse();
    expect(compare(family(A, B), direct)).toBe(true);
  });

  it("differ when two children have their parents swapped", () => {
    // Content no longer tells the two children apart, only whose they are.
    const child = (chat_id: string, content: string, own: string) => ({ id: own, chat_id, content });
    const rest = { chats: parents(A, B), chat_messages: [child(A, "x", C), child(B, "y", D)] };
    expect(compare(rest, { chats: parents(a, b), chat_messages: [child(a, "x", c), child(b, "y", d)] })).toBe(true);
    expect(compare(rest, { chats: parents(a, b), chat_messages: [child(b, "x", c), child(a, "y", d)] })).toBe(false);
  });

  it("differ when both children have one parent", () => {
    expect(compare(family(A, B), family(a, b, [a, a]))).toBe(false);
  });

  it("follow ids through text, keys and nested values", () => {
    const row = (first: string, second: string) => ({ jobs: [{ id: first, key: `memory:${second}:x`, payload: { [second]: [{ of: first }] } }] });
    expect(compare(row(A, B), row(a, b))).toBe(true);
    expect(compare(row(A, B), { jobs: [{ id: a, key: `memory:${b}:x`, payload: { [b]: [{ of: b }] } }] })).toBe(false);
  });

  it("differ from what an earlier answer said", () => {
    const pairs = pairing();
    expect(pairs.answer({ data: { id: A } }, { data: { id: a } })).toEqual({ data: { id: A } });
    expect(compare({ chats: parents(A, B) }, { chats: parents(a, b) }, pairs)).toBe(true);
    const others = pairing();
    others.answer({ data: { id: A } }, { data: { id: b } });
    expect(compare({ chats: parents(A, B) }, { chats: parents(a, b) }, others)).toBe(false);
  });

  it("may be the same but for their ids, in a ring as well", () => {
    const ring = (ids: string[]) => ({ nodes: ids.map((own, index) => ({ id: own, next: ids[(index + 1) % ids.length] })) });
    expect(compare(ring([A, B, C]), ring([c, a, b]))).toBe(true);
    // Two rings of three look like one of six from every node.
    const six = ["1", "2", "3", "4", "5", "6"].map(uuid);
    const threes = ["7", "8", "9", "a", "b", "c"].map(uuid);
    expect(compare(ring(six), { nodes: [...ring(threes.slice(0, 3)).nodes, ...ring(threes.slice(3)).nodes] })).toBe(false);
  });

  it("differ when a seeded id was replaced by a generated one", () => {
    expect(compare({ chats: [{ id: id("chats", 1) }] }, { chats: [{ id: a }] })).toBe(false);
  });

  it.each([
    ["the clock's, a statement later", "chats", "created_at", T2, true],
    ["the clock's, too late for that", "chats", "created_at", "2026-12-21T10:00:01.123456+00:00", false],
    ["the clock's, but earlier", "chats", "created_at", "2026-12-21T10:00:00.123000+00:00", false],
    ["a caller's, equal", "org_departure_archives", "expires_at", T, true],
    ["a caller's, a moment later", "org_departure_archives", "expires_at", T2, false],
    ["a caller's, without its microseconds", "org_departure_archives", "expires_at", "2026-12-21T10:00:00.123+00:00", false],
  ])("with a time that is %s", (_, table, column, time, alike) => {
    expect(compare({ [table]: [{ [column]: T }] }, { [table]: [{ [column]: time }] })).toBe(alike);
  });

  it("alike but for their times are compared in the order they were written", () => {
    const rows = (...times: string[]) => ({ chats: times.map((created_at) => ({ created_at })) });
    expect(compare(rows(T, "2026-12-21T11:00:00+00:00"), rows("2026-12-21T11:00:00.001+00:00", T2))).toBe(true);
    expect(compare(rows(T, "2026-12-21T11:00:00+00:00"), rows(T2, "2026-12-21T12:00:00+00:00"))).toBe(false);
  });
});

describe("an answer", () => {
  const alike = (rest: unknown, direct: unknown) => JSON.stringify(pairing().answer(rest, direct)) === JSON.stringify(rest);
  it.each<[string, unknown, unknown, boolean]>([
    ["with other ids in the same places", [{ id: A, parent: B }, { id: B, parent: null }], [{ id: a, parent: b }, { id: b, parent: null }], true],
    ["with one id where there were two", [{ id: A, parent: B }], [{ id: a, parent: a }], false],
    ["with two ids where there was one", [{ id: A, parent: A }], [{ id: a, parent: b }], false],
    ["with its keys in another order", { id: 1, name: "x" }, { name: "x", id: 1 }, false],
    ["with its rows in another order", [1, 2], [2, 1], false],
    ["with a time from the clock", { created_at: T }, { created_at: T2 }, true],
    ["with a caller's time changed", { title: T }, { title: T2 }, false],
    ["with an error that quotes the row", { details: `(${A}, ${T})` }, { details: `(${a}, ${T2})` }, true],
    ["without a value", { created_at: T }, { created_at: null }, false],
    ["without a key", { id: 1, name: null }, { id: 1 }, false],
    ["with a key of its own", { id: 1 }, { id: 1, name: null }, false],
  ])("%s", (_, rest, direct, same) => {
    expect(alike(rest, direct)).toBe(same);
  });
});
