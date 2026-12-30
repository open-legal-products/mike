import { describe, expect, it } from "vitest";
import {
  BrokerAuthorizationUnavailableError,
  BrokerUnauthenticatedError,
  createDatabaseAuthorizer,
} from "./authorizer";
import { databaseIdentity } from "../auth/credential";
import { brokerDatabaseConfiguration, brokerDirectDatabaseUrl } from "./userClient";

describe("the broker's way to the database", () => {
  it("is the data API unless it was given the login requests act on", () => {
    expect(brokerDirectDatabaseUrl({})).toBeNull();
    expect(brokerDirectDatabaseUrl({ MIKE_USER_DATABASE_URL: "  " })).toBeNull();
    expect(brokerDirectDatabaseUrl({ MIKE_USER_DATABASE_URL: " postgres://mike_user:x@db/mike " })).toBe("postgres://mike_user:x@db/mike");
    expect(() => brokerDatabaseConfiguration({})).toThrow(/SUPABASE_GATE_SECRET/);
  });

  it("names the kind of credential by AUTH_DRIVER, as the API does, not by how the token looks", () => {
    const before = process.env.AUTH_DRIVER;
    try {
      for (const token of ["aaa.bbb.ccc", "ab12".repeat(8)]) {
        process.env.AUTH_DRIVER = "builtin";
        expect(databaseIdentity(token)).toEqual({ scheme: "session", credential: token });
        process.env.AUTH_DRIVER = "supabase";
        expect(databaseIdentity(token)).toEqual({ scheme: "jwt", credential: token });
      }
    } finally {
      if (before === undefined) delete process.env.AUTH_DRIVER;
      else process.env.AUTH_DRIVER = before;
    }
  });
});

describe("what the database's refusal means to the broker", () => {
  const answering = (result: unknown) => createDatabaseAuthorizer(() => ({ rpc: async () => result }));

  it("takes a credential with no live session behind it as nobody, by either route", async () => {
    // Asked directly, and through the data API once a token's session has ended.
    const ended = { data: null, error: { code: "42501", message: "session_not_found" }, status: 403 };
    await expect(answering(ended).access("token", "documents/a")).rejects.toBeInstanceOf(BrokerUnauthenticatedError);
    await expect(answering(ended).deletable("token", "documents/a")).rejects.toBeInstanceOf(BrokerUnauthenticatedError);
    // PostgREST's own answer to a token it cannot accept.
    const unsigned = { data: null, error: { code: "PGRST301", message: "JWSError" }, status: 401 };
    await expect(answering(unsigned).access("token", "documents/a")).rejects.toBeInstanceOf(BrokerUnauthenticatedError);
  });

  it("decides nothing when the database refuses for another reason", async () => {
    for (const message of ["mfa_verification_required", "direct access to the database is not allowed", "permission denied for table documents"]) {
      const refused = { data: null, error: { code: "42501", message }, status: 403 };
      await expect(answering(refused).access("token", "documents/a")).rejects.toBeInstanceOf(BrokerAuthorizationUnavailableError);
    }
  });
});
