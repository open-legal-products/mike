// What a user token may do with an object key, asked of the database as that
// user (public.storage_object_access and friends, migration
// 20261229_22_storage_object_access.sql). The broker never decides access on
// its own and never trusts a user id or verdict sent by the API.

import type { ObjectAccess } from "../storage/brokerProtocol";

/** The token was refused by the database: missing, malformed or expired. */
export class BrokerUnauthenticatedError extends Error {
  constructor() {
    super("The access token was refused");
    this.name = "BrokerUnauthenticatedError";
  }
}

/** The authorisation lookup failed; nothing may be done. */
export class BrokerAuthorizationUnavailableError extends Error {
  constructor(options?: { cause?: unknown }) {
    super("Object access could not be decided", options);
    this.name = "BrokerAuthorizationUnavailableError";
  }
}

export type BrokerAuthorizer = {
  /** 'write' (implies read), 'read', or null for no access. */
  access(token: string, key: string): Promise<ObjectAccess | null>;
  /** The same answer for many keys at once (prefix listings). */
  accessMany(token: string, keys: readonly string[]): Promise<Map<string, ObjectAccess | null>>;
  /** Whether the caller may delete the object. */
  deletable(token: string, key: string): Promise<boolean>;
};

type RpcResult = { data: unknown; error: { code?: string; message?: string } | null; status?: number };

function check(result: RpcResult): unknown {
  if (!result.error) return result.data;
  // PostgREST answers 401 (PGRST301/302/303) for a token it cannot accept.
  if (result.status === 401 || /^PGRST30\d$/.test(result.error.code ?? "")) {
    throw new BrokerUnauthenticatedError();
  }
  // The database's own word for a credential with no live session behind it
  // (authz.enforce_sign_in_rules, authz.begin_request): the only refusal a
  // forged or ended one gets where the database is asked directly.
  if (result.error.code === "42501" && result.error.message === "session_not_found") {
    throw new BrokerUnauthenticatedError();
  }
  throw new BrokerAuthorizationUnavailableError({ cause: result.error });
}

function asAccess(value: unknown): ObjectAccess | null {
  return value === "write" || value === "read" ? value : null;
}

/** Most keys one lookup carries; a listing is asked in chunks of this size. */
export const ACCESS_BATCH_SIZE = 500;

/** As much of a user's database client as the questions below need. */
export type BrokerUserClient = {
  rpc(name: string, args?: Record<string, unknown>): PromiseLike<unknown>;
};

export function createDatabaseAuthorizer(
  clientFor: (token: string) => BrokerUserClient,
): BrokerAuthorizer {
  return {
    async access(token, key) {
      const result = await clientFor(token).rpc("storage_object_access", { p_key: key });
      return asAccess(check(result as RpcResult));
    },

    async accessMany(token, keys) {
      const verdicts = new Map<string, ObjectAccess | null>();
      const client = clientFor(token);
      for (let start = 0; start < keys.length; start += ACCESS_BATCH_SIZE) {
        const batch = keys.slice(start, start + ACCESS_BATCH_SIZE);
        const result = await client.rpc("storage_objects_access", { p_keys: batch });
        const rows = check(result as RpcResult);
        for (const key of batch) verdicts.set(key, null);
        if (Array.isArray(rows)) {
          for (const row of rows as Array<{ key?: unknown; access?: unknown }>) {
            if (typeof row.key === "string" && verdicts.has(row.key)) {
              verdicts.set(row.key, asAccess(row.access));
            }
          }
        }
      }
      return verdicts;
    },

    async deletable(token, key) {
      const result = await clientFor(token).rpc("storage_object_deletable", { p_key: key });
      return check(result as RpcResult) === true;
    },
  };
}
