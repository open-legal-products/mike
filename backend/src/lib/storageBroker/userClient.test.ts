import { describe, expect, it } from "vitest";
import {
  BrokerAuthorizationUnavailableError,
  BrokerUnauthenticatedError,
  createDatabaseAuthorizer,
} from "./authorizer";
import { brokerDatabaseConfiguration, brokerDirectDatabaseUrl, brokerIdentity } from "./userClient";

describe("the broker's way to the database", () => {
  it("is the data API unless it was given the login requests act on", () => {
    expect(brokerDirectDatabaseUrl({})).toBeNull();
    expect(brokerDirectDatabaseUrl({ MIKE_USER_DATABASE_URL: "  " })).toBeNull();
    expect(brokerDirectDatabaseUrl({ MIKE_USER_DATABASE_URL: " postgres://mike_user:x@db/mike " })).toBe("postgres://mike_user:x@db/mike");
    expect(() => brokerDatabaseConfiguration({})).toThrow(/SUPABASE_GATE_SECRET/);
  });

  it("tells a Supabase Auth token from a session of the backend's own sign-in", () => {
    expect(brokerIdentity("aaa.bbb.ccc")).toEqual({ scheme: "jwt", credential: "aaa.bbb.ccc" });
    // What lib/auth/builtin seals a session token to: base64url, which has no dot.
    const sealed = "q0G7n3mQx1-Zk_8yQ2r5T9u0wVbXcDeFgHiJkLmNoPq";
    expect(brokerIdentity(sealed)).toEqual({ scheme: "session", credential: sealed });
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
