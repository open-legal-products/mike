import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MikeApiError,
  createA2aRemoteAgent,
  listA2aRemoteAgents,
  signOutA2aAgent,
  startA2aAgentSignIn,
  updateA2aRemoteAgent,
  type A2aRemoteAgent,
} from "@/app/lib/mikeApi";
import userEvent from "@testing-library/user-event";
import { RemoteAgentsSection } from "./RemoteAgentsSection";

vi.mock("@/app/lib/mikeApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/app/lib/mikeApi")>()),
  listA2aRemoteAgents: vi.fn(),
  createA2aRemoteAgent: vi.fn(),
  startA2aAgentSignIn: vi.fn(),
  signOutA2aAgent: vi.fn(),
  updateA2aRemoteAgent: vi.fn(),
}));

const notifyError = vi.hoisted(() => vi.fn());
vi.mock("@/app/lib/userFacingError", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/app/lib/userFacingError")>()),
  notifyError,
}));

const CALLBACK = "https://mike.example.com";

function agent(overrides: Partial<A2aRemoteAgent> = {}): A2aRemoteAgent {
  return {
    id: "agent-1",
    name: "LegalTwin",
    description: null,
    card_url: "https://twin.example.com/.well-known/agent-card.json",
    endpoint_url: "https://twin.example.com/a2a",
    skills: [{ id: "s", name: "Research" }],
    delivery: "push",
    has_token: false,
    auth: "oauth",
    sign_in: { host: "login.twin.example.com", signed_in: false, signed_in_at: null, client_id: null, has_client_secret: false },
    enabled: true,
    card_fetched_at: null,
    last_used_at: null,
    created_at: "2026-12-01T00:00:00Z",
    ...overrides,
  };
}

const signedIn = (base = agent()) =>
  agent({ ...base, sign_in: { host: "login.twin.example.com", signed_in: true, signed_in_at: "2026-12-20T00:00:00Z", client_id: null, has_client_secret: false } });

function post(data: unknown, origin = CALLBACK) {
  act(() => {
    window.dispatchEvent(new MessageEvent("message", { origin, data }));
  });
}

describe("RemoteAgentsSection sign-in", () => {
  let popup: { location: { href: string }; close: ReturnType<typeof vi.fn> };
  let open: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.mocked(listA2aRemoteAgents).mockReset();
    vi.mocked(createA2aRemoteAgent).mockReset();
    vi.mocked(startA2aAgentSignIn).mockReset();
    vi.mocked(signOutA2aAgent).mockReset();
    vi.mocked(updateA2aRemoteAgent).mockReset();
    notifyError.mockReset();
    popup = { location: { href: "about:blank" }, close: vi.fn() };
    open = vi.fn(() => popup);
    vi.stubGlobal("open", open);
    vi.mocked(startA2aAgentSignIn).mockResolvedValue({
      authorizationUrl: "https://login.twin.example.com/authorize",
      callbackOrigin: `${CALLBACK}/a2a/oauth/callback`,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("says where the person still has to sign in, and offers Sign in", async () => {
    vi.mocked(listA2aRemoteAgents).mockResolvedValue([agent()]);
    render(<RemoteAgentsSection workspace={undefined} />);

    expect(await screen.findByText("1 skill · Sign-in needed at login.twin.example.com")).toBeInTheDocument();
    expect(screen.queryByText(/Token saved/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign in to LegalTwin" })).toHaveTextContent("Sign in");
    expect(screen.queryByRole("button", { name: /Sign out/ })).not.toBeInTheDocument();
  });

  it("says when the person is signed in, and offers Sign in again and Sign out", async () => {
    vi.mocked(listA2aRemoteAgents).mockResolvedValue([signedIn()]);
    render(<RemoteAgentsSection workspace={undefined} />);

    expect(await screen.findByText("1 skill · Signed in at login.twin.example.com")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign in again to LegalTwin" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign out of LegalTwin" })).toBeInTheDocument();
  });

  it("sets what a message to the agent does: Always allow, Ask, or Never", async () => {
    const user = userEvent.setup();
    vi.mocked(listA2aRemoteAgents).mockResolvedValue([signedIn()]);
    vi.mocked(updateA2aRemoteAgent).mockImplementation(async (_id, input) => ({
      ...signedIn(),
      enabled: input.enabled ?? true,
      permission: input.permission ?? "ask",
    }));
    render(<RemoteAgentsSection workspace="ws-1" />);

    await user.click(await screen.findByRole("button", { name: "Messages to LegalTwin: Ask" }));
    await user.click(screen.getByRole("menuitemradio", { name: "Always allow" }));
    expect(updateA2aRemoteAgent).toHaveBeenLastCalledWith("agent-1", { enabled: true, permission: "allow" }, "ws-1");
    expect(await screen.findByRole("button", { name: "Messages to LegalTwin: Always allow" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Messages to LegalTwin: Always allow" }));
    await user.click(screen.getByRole("menuitemradio", { name: "Never" }));
    expect(updateA2aRemoteAgent).toHaveBeenLastCalledWith("agent-1", { enabled: false }, "ws-1");
    expect(await screen.findByRole("button", { name: "Messages to LegalTwin: Never" })).toBeInTheDocument();
  });

  it("keeps each agent busy until its own change ends, whatever another agent's does", async () => {
    const first = signedIn();
    const second = signedIn(agent({ id: "agent-2", name: "Conflicts" }));
    vi.mocked(listA2aRemoteAgents).mockResolvedValue([first, second]);
    let finishFirst: (value: A2aRemoteAgent) => void = () => {};
    vi.mocked(signOutA2aAgent)
      .mockImplementationOnce(() => new Promise((resolve) => (finishFirst = resolve)))
      .mockResolvedValueOnce(agent({ id: "agent-2", name: "Conflicts" }));
    render(<RemoteAgentsSection workspace={undefined} />);
    const signOutFirst = await screen.findByRole("button", { name: "Sign out of LegalTwin" });
    fireEvent.click(signOutFirst);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Sign out of Conflicts" }));
    });
    // The second agent's change ended; the first agent's is still under way.
    expect(screen.queryByRole("button", { name: "Sign out of Conflicts" })).toBeNull();
    expect(screen.getByRole("button", { name: "Sign out of LegalTwin" })).toBeDisabled();
    await act(async () => finishFirst(agent()));
    expect(screen.queryByRole("button", { name: "Sign out of LegalTwin" })).toBeNull();
  });

  it("keeps the token line for bearer agents", async () => {
    vi.mocked(listA2aRemoteAgents).mockResolvedValue([agent({ auth: "bearer", has_token: true, sign_in: null })]);
    render(<RemoteAgentsSection workspace={undefined} />);

    expect(await screen.findByText("1 skill · Token saved")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Sign in/ })).not.toBeInTheDocument();
  });

  it("signs in through the popup and finishes on a message from the callback origin only", async () => {
    vi.mocked(listA2aRemoteAgents).mockResolvedValue([agent()]);
    render(<RemoteAgentsSection workspace="ws-1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Sign in to LegalTwin" }));

    expect(open).toHaveBeenCalledWith("about:blank", expect.any(String), expect.any(String));
    expect(startA2aAgentSignIn).toHaveBeenCalledWith("agent-1", "ws-1");
    await waitFor(() => expect(popup.location.href).toBe("https://login.twin.example.com/authorize"));
    expect(screen.getByRole("status")).toHaveTextContent("Waiting for you to sign in at login.twin.example.com");

    vi.mocked(listA2aRemoteAgents).mockResolvedValue([signedIn()]);
    post({ type: "a2a_oauth_result", success: true, agentId: "agent-1" }, "https://evil.example.com");
    expect(screen.getByRole("status")).toBeInTheDocument();

    post({ type: "a2a_oauth_result", success: true, agentId: "agent-1" });
    expect(await screen.findByText("1 skill · Signed in at login.twin.example.com")).toBeInTheDocument();
    expect(popup.close).toHaveBeenCalled();
    expect(notifyError).not.toHaveBeenCalled();
  });

  it("finishes by polling when the popup cannot message back", async () => {
    vi.mocked(listA2aRemoteAgents).mockResolvedValue([agent()]);
    render(<RemoteAgentsSection workspace={undefined} />);
    const button = await screen.findByRole("button", { name: "Sign in to LegalTwin" });

    vi.useFakeTimers();
    fireEvent.click(button);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    vi.mocked(listA2aRemoteAgents).mockResolvedValue([signedIn()]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    vi.useRealTimers();

    expect(await screen.findByText("1 skill · Signed in at login.twin.example.com")).toBeInTheDocument();
    expect(popup.close).toHaveBeenCalled();
  });

  it("keeps waiting on Sign in again until a new sign-in arrives", async () => {
    vi.mocked(listA2aRemoteAgents).mockResolvedValue([signedIn()]);
    render(<RemoteAgentsSection workspace={undefined} />);
    const button = await screen.findByRole("button", { name: "Sign in again to LegalTwin" });

    vi.useFakeTimers();
    fireEvent.click(button);
    // The old sign-in is still there: the popup stays open.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(popup.close).not.toHaveBeenCalled();
    vi.mocked(listA2aRemoteAgents).mockResolvedValue([
      agent({ sign_in: { host: "login.twin.example.com", signed_in: true, signed_in_at: "2026-12-23T00:00:00Z", client_id: null, has_client_secret: false } }),
    ]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    vi.useRealTimers();
    await waitFor(() => expect(popup.close).toHaveBeenCalled());
  });

  it("closes the popup and shows the reason when the start call is refused", async () => {
    vi.mocked(listA2aRemoteAgents).mockResolvedValue([agent()]);
    const refusal = new MikeApiError({
      message: "Mike is not registered with login.twin.example.com.",
      status: 400,
      code: "a2a_oauth_client_missing",
    });
    vi.mocked(startA2aAgentSignIn).mockRejectedValue(refusal);
    render(<RemoteAgentsSection workspace={undefined} />);
    fireEvent.click(await screen.findByRole("button", { name: "Sign in to LegalTwin" }));

    await waitFor(() => expect(notifyError).toHaveBeenCalledWith(refusal, expect.anything()));
    expect(popup.close).toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Sign in to LegalTwin" })).toBeEnabled();
  });

  it("can cancel waiting for sign-in", async () => {
    vi.mocked(listA2aRemoteAgents).mockResolvedValue([agent()]);
    render(<RemoteAgentsSection workspace={undefined} />);
    fireEvent.click(await screen.findByRole("button", { name: "Sign in to LegalTwin" }));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel sign-in" }));

    const signInButton = await screen.findByRole("button", { name: "Sign in to LegalTwin" });
    expect(popup.close).toHaveBeenCalled();
    // Focus goes back where the person started, not to the page.
    await waitFor(() => expect(signInButton).toHaveFocus());
  });

  it("signs out with DELETE and shows the updated row", async () => {
    vi.mocked(listA2aRemoteAgents).mockResolvedValue([signedIn()]);
    vi.mocked(signOutA2aAgent).mockResolvedValue(agent());
    render(<RemoteAgentsSection workspace="ws-1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Sign out of LegalTwin" }));

    expect(signOutA2aAgent).toHaveBeenCalledWith("agent-1", "ws-1");
    expect(await screen.findByText("1 skill · Sign-in needed at login.twin.example.com")).toBeInTheDocument();
  });

  describe("adding an agent that needs sign-in", () => {
    async function addAgent() {
      vi.mocked(listA2aRemoteAgents).mockResolvedValue([]);
      vi.mocked(createA2aRemoteAgent).mockResolvedValue(agent());
      render(<RemoteAgentsSection workspace={undefined} />);
      await screen.findByText("No remote agents in this workspace.");
      fireEvent.click(screen.getByRole("button", { name: "Add agent" }));
      fireEvent.change(screen.getByLabelText("Agent card URL"), {
        target: { value: "https://twin.example.com/.well-known/agent-card.json" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Add" }));
      return screen.findByRole("dialog");
    }

    it("asks the person to sign in, and closes once signed in", async () => {
      const dialog = await addAgent();
      expect(
        await within(dialog).findByText(/To use this agent, sign in at login\.twin\.example\.com/),
      ).toBeInTheDocument();
      expect(createA2aRemoteAgent).toHaveBeenCalledWith(
        { card_url: "https://twin.example.com/.well-known/agent-card.json", bearer_token: null },
        undefined,
      );

      vi.mocked(listA2aRemoteAgents).mockResolvedValue([signedIn()]);
      fireEvent.click(within(dialog).getByRole("button", { name: "Sign in" }));
      await waitFor(() => expect(popup.location.href).toBe("https://login.twin.example.com/authorize"));
      post({ type: "a2a_oauth_result", success: true, agentId: "agent-1" });

      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      expect(await screen.findByText("1 skill · Signed in at login.twin.example.com")).toBeInTheDocument();
    });

    it("shows a refused sign-in in the dialog", async () => {
      vi.mocked(startA2aAgentSignIn).mockRejectedValue(
        new MikeApiError({
          message: "Mike is not registered with login.twin.example.com. Ask your administrator.",
          status: 400,
          code: "a2a_oauth_client_missing",
        }),
      );
      const dialog = await addAgent();
      fireEvent.click(await within(dialog).findByRole("button", { name: "Sign in" }));

      expect(await within(dialog).findByRole("alert")).toHaveTextContent(
        "Mike is not registered with login.twin.example.com. Ask your administrator.",
      );
      expect(popup.close).toHaveBeenCalled();
    });

    it("sends the client ID and secret entered for the sign-in server", async () => {
      vi.mocked(listA2aRemoteAgents).mockResolvedValue([]);
      vi.mocked(createA2aRemoteAgent).mockResolvedValue(agent());
      render(<RemoteAgentsSection workspace={undefined} />);
      await screen.findByText("No remote agents in this workspace.");
      fireEvent.click(screen.getByRole("button", { name: "Add agent" }));
      fireEvent.change(screen.getByLabelText("Agent card URL"), {
        target: { value: "https://twin.example.com/.well-known/agent-card.json" },
      });
      // The secret field appears once there is a client ID.
      expect(screen.queryByLabelText("Client secret (optional)")).not.toBeInTheDocument();
      fireEvent.change(screen.getByLabelText("Client ID (optional)"), { target: { value: " mike " } });
      fireEvent.change(screen.getByLabelText("Client secret (optional)"), { target: { value: "s3cret" } });
      fireEvent.click(screen.getByRole("button", { name: "Add" }));

      await waitFor(() =>
        expect(createA2aRemoteAgent).toHaveBeenCalledWith(
          {
            card_url: "https://twin.example.com/.well-known/agent-card.json",
            bearer_token: null,
            oauth_client_id: "mike",
            oauth_client_secret: "s3cret",
          },
          undefined,
        ),
      );
    });

    it("lets the person sign in later, keeping the agent in the list", async () => {
      const dialog = await addAgent();
      fireEvent.click(await within(dialog).findByRole("button", { name: "Later" }));

      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      expect(screen.getByText("1 skill · Sign-in needed at login.twin.example.com")).toBeInTheDocument();
      expect(open).not.toHaveBeenCalled();
    });
  });
});

describe("RemoteAgentsSection client for the sign-in server", () => {
  beforeEach(() => {
    vi.mocked(listA2aRemoteAgents).mockReset();
    vi.mocked(updateA2aRemoteAgent).mockReset();
  });

  async function editAgent(saved: A2aRemoteAgent) {
    vi.mocked(listA2aRemoteAgents).mockResolvedValue([saved]);
    vi.mocked(updateA2aRemoteAgent).mockImplementation(async () => saved);
    render(<RemoteAgentsSection workspace={undefined} />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit LegalTwin" }));
    return screen.findByRole("dialog");
  }

  it("shows the saved client ID and sends only what changed", async () => {
    const saved = agent({
      sign_in: { host: "login.twin.example.com", signed_in: true, signed_in_at: null, client_id: "mike", has_client_secret: true },
    });
    const dialog = await editAgent(saved);
    expect(within(dialog).getByLabelText("Client ID (optional)")).toHaveValue("mike");
    expect(within(dialog).getByLabelText("Client secret (optional)")).toHaveAttribute(
      "placeholder",
      "Leave empty to keep the saved secret",
    );
    fireEvent.click(within(dialog).getByLabelText("Remove the saved secret"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(updateA2aRemoteAgent).toHaveBeenCalledWith(
        "agent-1",
        { oauth_client_id: "mike", oauth_client_secret: null },
        undefined,
      ),
    );
  });

  it("clears the client ID so Mike registers itself again", async () => {
    const saved = agent({
      sign_in: { host: "login.twin.example.com", signed_in: false, signed_in_at: null, client_id: "mike", has_client_secret: false },
    });
    const dialog = await editAgent(saved);
    fireEvent.change(within(dialog).getByLabelText("Client ID (optional)"), { target: { value: "" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(updateA2aRemoteAgent).toHaveBeenCalledWith("agent-1", { oauth_client_id: null }, undefined),
    );
  });

  it("offers no client fields for an agent without a sign-in", async () => {
    const dialog = await editAgent(agent({ auth: "bearer", has_token: true, sign_in: null }));
    expect(within(dialog).queryByLabelText("Client ID (optional)")).not.toBeInTheDocument();
  });
});
