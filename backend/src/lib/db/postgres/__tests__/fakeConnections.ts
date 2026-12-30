import type { Db } from "../../types";
import { createBuilder } from "../builder";
import { CATALOG_SQL, type Catalog } from "../catalog";
import type { Acting, Connections, TextRow } from "../pool";
import { Session, type Identity } from "../session";
import { CATALOG } from "./testCatalog";

export type Sent = { via: "read" | "query" | "queryIf"; text: string; values: readonly string[]; acting?: Acting };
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
  const respond = async (via: Sent["via"], text: string, values: readonly string[] = [], acting?: Acting): Promise<TextRow[]> => {
    if (text === CATALOG_SQL) {
      state.catalogReads += 1;
      return [{ json: catalogJson(state.catalog) }];
    }
    sent.push({ via, text, values, ...(acting ? { acting } : {}) });
    const reply = replies.shift() ?? { total: null, returned: "0", inserted: null, body: "[]" };
    if (reply instanceof Error) throw reply;
    return [reply];
  };
  const connections = {
    admit: <T>(work: () => Promise<T>) => work(),
    read: (text: string, values?: readonly string[], acting?: Acting) => respond("read", text, values, acting),
    query: (text: string, values?: readonly string[], acting?: Acting) => respond("query", text, values, acting),
    queryIf: async <T>(text: string, values: readonly string[], accept: (rows: TextRow[]) => T, acting?: Acting) =>
      accept(await respond("queryIf", text, values, acting)),
  } as unknown as Connections;
  const session = new Session(connections, async () => {});
  const db: Db = createBuilder(session);
  /** The same pool, for one signed-in user's request. */
  const as = (identity: Identity): Db => createBuilder(session.as(identity));
  return { db, as, sent, state };
}
