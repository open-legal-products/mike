import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { describeError } from "@mike/client";
import { OAUTH_POPUP_TIMEOUT_MS, signInWithPopup, type OAuthPopupOptions } from "./oauthPopup";

const CALLBACK = "https://mike.example.com";

function fakePopup() {
  return { location: { href: "about:blank" }, close: vi.fn() };
}

function post(origin: string, data: unknown) {
  window.dispatchEvent(new MessageEvent("message", { origin, data }));
}

/** Let the awaited start call resolve and the listeners attach. */
async function flush() {
  await vi.advanceTimersByTimeAsync(0);
}

describe("signInWithPopup", () => {
  let popup: ReturnType<typeof fakePopup>;
  let open: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    popup = fakePopup();
    open = vi.fn(() => popup);
    vi.stubGlobal("open", open);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function options(overrides: Partial<OAuthPopupOptions> = {}): OAuthPopupOptions {
    return {
      popupName: "test_oauth",
      start: vi.fn(async () => ({ authorizationUrl: "https://idp.example.com/authorize", callbackOrigin: `${CALLBACK}/cb` })),
      messageType: "a2a_oauth_result",
      agentId: "agent-1",
      isSignedIn: vi.fn(async () => false),
      ...overrides,
    };
  }

  it("opens the popup before the start call resolves, then navigates it", async () => {
    let release: (value: { authorizationUrl: string; callbackOrigin: string }) => void = () => {};
    const start = vi.fn(() => new Promise<{ authorizationUrl: string; callbackOrigin: string }>((r) => (release = r)));
    const done = signInWithPopup(options({ start }));
    expect(open).toHaveBeenCalledWith("about:blank", "test_oauth", expect.any(String));
    expect(popup.location.href).toBe("about:blank");

    release({ authorizationUrl: "https://idp.example.com/authorize", callbackOrigin: CALLBACK });
    await flush();
    expect(popup.location.href).toBe("https://idp.example.com/authorize");

    post(CALLBACK, { type: "a2a_oauth_result", success: true, agentId: "agent-1" });
    await expect(done).resolves.toBeUndefined();
    expect(popup.close).toHaveBeenCalled();
  });

  it("ignores messages from another origin, of another type or for another agent", async () => {
    const isSignedIn = vi.fn(async () => false);
    let resolved = false;
    const done = signInWithPopup(options({ isSignedIn })).then(() => (resolved = true));
    await flush();

    post("https://evil.example.com", { type: "a2a_oauth_result", success: true, agentId: "agent-1" });
    post(CALLBACK, { type: "mcp_oauth_result", success: true });
    post(CALLBACK, { type: "a2a_oauth_result", success: true, agentId: "agent-2" });
    await flush();
    expect(resolved).toBe(false);

    post(CALLBACK, { type: "a2a_oauth_result", success: true });
    await done;
    expect(resolved).toBe(true);
  });

  it("rejects with the callback's detail when sign-in failed", async () => {
    const done = signInWithPopup(options());
    await flush();
    post(CALLBACK, { type: "a2a_oauth_result", success: false, agentId: "agent-1", detail: "You declined access." });
    const error = await done.catch((e: unknown) => e);
    expect(describeError(error).message).toBe("You declined access.");
    expect(popup.close).toHaveBeenCalled();
  });

  it("resolves by polling when the popup cannot message back, backing off after a minute", async () => {
    let polls = 0;
    const isSignedIn = vi.fn(async () => ++polls >= 42);
    const done = signInWithPopup(options({ isSignedIn }));
    await flush();

    await vi.advanceTimersByTimeAsync(1500);
    expect(isSignedIn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(58_500);
    expect(isSignedIn).toHaveBeenCalledTimes(40);
    await vi.advanceTimersByTimeAsync(1500);
    expect(isSignedIn).toHaveBeenCalledTimes(40);
    await vi.advanceTimersByTimeAsync(3500);
    expect(isSignedIn).toHaveBeenCalledTimes(41);
    await vi.advanceTimersByTimeAsync(5000);
    await expect(done).resolves.toBeUndefined();
  });

  it("keeps waiting through a failed poll", async () => {
    const isSignedIn = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(true);
    const done = signInWithPopup(options({ isSignedIn }));
    await flush();
    await vi.advanceTimersByTimeAsync(3000);
    await expect(done).resolves.toBeUndefined();
  });

  it("closes the blank popup and rethrows when the start call fails", async () => {
    const failure = new Error("Mike is not registered with idp.example.com.");
    const error = await signInWithPopup(options({ start: vi.fn(async () => Promise.reject(failure)) })).catch(
      (e: unknown) => e,
    );
    expect(error).toBe(failure);
    expect(popup.close).toHaveBeenCalled();
  });

  it("says so when the browser blocked the popup", async () => {
    open.mockReturnValue(null);
    const opts = options();
    const error = await signInWithPopup(opts).catch((e: unknown) => e);
    expect(describeError(error).message).toMatch(/blocked the sign-in window/);
    // Nothing was started at the server for a sign-in that cannot happen.
    expect(opts.start).not.toHaveBeenCalled();
  });

  it("rejects with an AbortError when cancelled", async () => {
    const controller = new AbortController();
    const done = signInWithPopup(options({ signal: controller.signal })).catch((e: unknown) => e);
    await flush();
    controller.abort();
    const error = await done;
    expect((error as Error).name).toBe("AbortError");
    expect(describeError(error).kind).toBe("aborted");
    expect(popup.close).toHaveBeenCalled();
  });

  it("gives up after ten minutes, when the server forgets the sign-in", async () => {
    const done = signInWithPopup(options()).catch((e: unknown) => e);
    await flush();
    await vi.advanceTimersByTimeAsync(OAUTH_POPUP_TIMEOUT_MS);
    expect(describeError(await done).message).toBe("Sign-in took too long. Try again.");
  });
});
