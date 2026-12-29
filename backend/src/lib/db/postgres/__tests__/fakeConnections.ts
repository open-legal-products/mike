import type { Db } from "../../types";
import { createBuilder } from "../builder";
import { CATALOG_SQL, type Catalog } from "../catalog";
import type { Connections, TextRow } from "../pool";
import { Session } from "../session";
import { CATALOG } from "./testCatalog";

export type Sent = { via: "read" | "query" | "queryIf"; text: string; values: readonly string[] };
type Reply = TextRow | Error;

const catalogJson = ({ relations, references, routines }: Catalog): string =>
  JSON.stringify({
    relations: [...relations.values()].map((relation) => ({ ...relation, columns: [...relation.columns] })),
    references,
    routines: [...routines.values()].flat(),
  });

/**
 * The builder over a pool that records what it is sent and answers with
 * `replies` in turn, or as an empty table would.
 */
export function fakeDb(...replies: Reply[]) {
  const sent: Sent[] = [];
  const state = { catalog: CATALOG, catalogReads: 0 };
  const respond = async (via: Sent["via"], text: string, values: readonly string[] = []): Promise<TextRow[]> => {
    if (text === CATALOG_SQL) {
      state.catalogReads += 1;
      return [{ json: catalogJson(state.catalog) }];
    }
    sent.push({ via, text, values });
    const reply = replies.shift() ?? { total: null, returned: "0", inserted: null, body: "[]" };
    if (reply instanceof Error) throw reply;
    return [reply];
  };
  const connections = {
    admit: <T>(work: () => Promise<T>) => work(),
    read: (text: string, values?: readonly string[]) => respond("read", text, values),
    query: (text: string, values?: readonly string[]) => respond("query", text, values),
    queryIf: async <T>(text: string, values: readonly string[], accept: (rows: TextRow[]) => T) =>
      accept(await respond("queryIf", text, values)),
  } as unknown as Connections;
  const db: Db = createBuilder(new Session(connections, async () => {}));
  return { db, sent, state };
}
