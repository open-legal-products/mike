import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const reportError = vi.hoisted(() => vi.fn((..._args: unknown[]) => "event-1"));
vi.mock("../observability/sentry", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  reportError,
}));
import { consumeAuthHandoff, issueAuthHandoff } from "../authHandoff";

describe("Word OAuth handoff tickets", () => {
  beforeEach(() => {
    process.env.AUTH_HANDOFF_ENCRYPTION_SECRET = "x".repeat(48);
  });
  afterEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  // Clearing expired tickets, and not failing the ticket when that fails,
  // is issue_auth_handoff's: one call, whichever handle issues it.
  it("issues a ticket in one call, without the ticket itself", async () => {
    const rpc = vi.fn(async (_name: string, _args: Record<string, unknown>) => ({ data: null, error: null }));
    const ticket = await issueAuthHandoff({
      userId: "user-1",
      requestId: "request-id-123456",
      origin: "https://word.example.test",
      session: { access_token: "a", refresh_token: "r" } as never,
      db: { rpc } as never,
    });

    expect(ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(rpc).toHaveBeenCalledOnce();
    const [name, args] = rpc.mock.calls[0];
    expect(name).toBe("issue_auth_handoff");
    expect(args).toMatchObject({ p_user_id: "user-1", p_request_id: "request-id-123456", p_origin: "https://word.example.test" });
    expect(args.p_ticket_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(args)).not.toContain(ticket);
  });

  it("fails when the ticket cannot be stored", async () => {
    const failure = { code: "57014", message: "statement timeout" };
    await expect(
      issueAuthHandoff({
        userId: "user-1",
        requestId: "request-id-123456",
        origin: "https://word.example.test",
        session: { access_token: "a", refresh_token: "r" } as never,
        db: { rpc: async () => ({ data: null, error: failure }) } as never,
      }),
    ).rejects.toBe(failure);
  });

  it("stores encrypted session data and consumes a ticket only once", async () => {
    let stored: Record<string, unknown> | null = null;
    let consumed = false;
    const database = {
      // issue_auth_handoff, as the row it stores.
      rpc: async (_name: string, args: Record<string, unknown>) => {
        stored = {
          user_id: args.p_user_id,
          ticket_hash: args.p_ticket_hash,
          request_id: args.p_request_id,
          origin: args.p_origin,
          encrypted_session: args.p_encrypted_session,
          session_iv: args.p_session_iv,
          session_tag: args.p_session_tag,
        };
        return { data: null, error: null };
      },
      from: () => ({
        update: () => {
          const chain = {
            eq: () => chain,
            is: () => chain,
            gt: () => chain,
            select: () => chain,
            maybeSingle: async () => {
              if (consumed || !stored) return { data: null, error: null };
              consumed = true;
              return { data: stored, error: null };
            },
          };
          return chain;
        },
      }),
    };
    const session = {
      access_token: "raw-access-token",
      refresh_token: "raw-refresh-token",
    };

    const ticket = await issueAuthHandoff({
      userId: "user-1",
      requestId: "request-id-123456",
      origin: "https://word.example.test",
      session: session as never,
      db: database as never,
    });

    expect(ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(stored).not.toBeNull();
    expect(JSON.stringify(stored)).not.toContain(session.access_token);
    expect(JSON.stringify(stored)).not.toContain(session.refresh_token);
    expect((stored as Record<string, unknown> | null)?.ticket_hash).not.toBe(
      ticket,
    );

    await expect(
      consumeAuthHandoff({
        ticket,
        requestId: "request-id-123456",
        origin: "https://word.example.test",
        db: database as never,
      }),
    ).resolves.toEqual({
      userId: "user-1",
      accessToken: session.access_token,
      refreshToken: session.refresh_token,
    });

    await expect(
      consumeAuthHandoff({
        ticket,
        requestId: "request-id-123456",
        origin: "https://word.example.test",
        db: database as never,
      }),
    ).resolves.toBeNull();
  });
});
