import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import ConnectorsPage from "./page";
import {
    MikeApiError,
    type McpConnectorSummary,
    cancelGoogleDriveOAuth,
    createMcpConnector,
    deleteMcpConnector,
    disconnectGoogleDrive,
    getGoogleDriveStatus,
    getGoogleWorkspaceStatus,
    getMcpConnector,
    listMcpConnectors,
    refreshMcpConnectorTools,
    setGoogleWorkspaceToolPermission,
    setGoogleDriveToolPermission,
    setMcpToolEnabled,
    setMcpToolPermission,
    startGoogleDriveOAuth,
    startMcpConnectorOAuth,
    updateGoogleDriveSettings,
    updateGoogleWorkspaceSettings,
    updateMcpConnector,
} from "@/app/lib/mikeApi";
import type { GoogleWorkspaceStatus } from "@mike/contracts";

// Replace only the network functions the OAuth popup flow drives; keep the real
// MikeApiError / isMfaRequiredError so `instanceof` checks in the page behave.
vi.mock("@/app/lib/mikeApi", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@/app/lib/mikeApi")>();
    return {
        ...actual,
        listMcpConnectors: vi.fn(),
        createMcpConnector: vi.fn(),
        deleteMcpConnector: vi.fn(),
        refreshMcpConnectorTools: vi.fn(),
        startMcpConnectorOAuth: vi.fn(),
        getMcpConnector: vi.fn(),
        updateMcpConnector: vi.fn(),
        setMcpToolEnabled: vi.fn(),
        setMcpToolPermission: vi.fn(),
        // Google answers "not connected" unless a test says otherwise: the
        // page shows placeholders until every connector source has answered.
        getGoogleDriveStatus: vi.fn(async () => ({
            configured: true, available: true, schemaReady: true, connected: false,
            scope: null, enabled: true, writeEnabled: false,
            pickerAvailable: false, tools: [], redirectUri: null,
        })),
        startGoogleDriveOAuth: vi.fn(),
        cancelGoogleDriveOAuth: vi.fn(),
        disconnectGoogleDrive: vi.fn(),
        updateGoogleDriveSettings: vi.fn(),
        setGoogleDriveToolPermission: vi.fn(),
        getGoogleWorkspaceStatus: vi.fn(async () => ({
            configured: true, available: true, schemaReady: true, connected: false,
            writeEnabled: false, enabled: true,
            readOnly: false, tools: [], redirectUri: null,
        })),
        updateGoogleWorkspaceSettings: vi.fn(),
        setGoogleWorkspaceToolPermission: vi.fn(),
    };
});

// The active workspace. Every test runs in Personal unless it says otherwise.
const workspaceState = vi.hoisted(() => ({
    workspaceId: "personal" as string | null,
    activeOrganization: null as { id: string; name: string } | null,
    // Only Personal unless a test says otherwise.
    organizations: [] as { id: string; name: string }[] | null,
}));
vi.mock("@/app/contexts/WorkspaceContext", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/app/contexts/WorkspaceContext")>()),
    useWorkspace: () => ({
        workspaceId: workspaceState.workspaceId,
        activeOrganization: workspaceState.activeOrganization,
        organizations: workspaceState.organizations,
    }),
}));

beforeEach(() => {
    workspaceState.workspaceId = "personal";
    workspaceState.activeOrganization = null;
    workspaceState.organizations = [];
    courtListener.workspaces = [];
});

// CourtListener's state and dialog have their own tests; here a test sets
// where the page should place it, and sees which workspace it was asked for.
const courtListener = vi.hoisted(() => ({
    loading: false,
    loadFailed: false,
    installed: false,
    enabled: true,
    setEnabled: vi.fn(),
    status: null as null | { tokenSource: "user" | "org" | null; bulkData: boolean },
    workspaces: [] as (string | undefined)[],
}));
vi.mock("@/app/components/settings/CourtListenerConnector", () => ({
    COURTLISTENER_NAME: "CourtListener",
    CourtListenerIcon: () => null,
    CourtListenerTokenModal: ({ open }: { open: boolean }) =>
        open ? <div role="dialog" aria-label="CourtListener token" /> : null,
    useCourtListenerConnector: (workspace?: string) => {
        courtListener.workspaces.push(workspace);
        return {
            ...courtListener,
            busy: false,
            saveToken: vi.fn(),
            deleteToken: vi.fn(),
        };
    },
}));

// Render nothing for the popup the key field carries.
vi.mock("@/app/components/popups/MfaVerificationPopup", () => ({
    MfaVerificationPopup: () => null,
    needsMfaVerification: vi.fn(),
}));

function makeSummary(
    overrides: Partial<McpConnectorSummary> = {},
): McpConnectorSummary {
    return {
        id: "connector-1",
        name: "Drive",
        transport: "streamable_http",
        serverUrl: "https://drivemcp.googleapis.com/mcp",
        authType: "oauth",
        enabled: true,
        hasAuthConfig: false,
        customHeaderKeys: [],
        oauthConnected: false,
        toolPolicy: {},
        tools: [],
        toolCount: 0,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        ...overrides,
    };
}

// Flush a generous number of microtask turns so the awaited create -> refresh
// -> startOAuth chain settles up to the point where the poll timer is armed.
async function flushMicrotasks() {
    for (let i = 0; i < 30; i += 1) {
        await Promise.resolve();
    }
}

// Drive the Add flow to the "auth" step, at which point the completion poll is
// running (getMcpConnector every 1.5s). Returns after the first poll has fired.
async function reachAuthStepAndFirstPoll() {
    render(<ConnectorsPage />);
    await act(async () => {
        await flushMicrotasks();
    });

    fireEvent.click(
        screen.getByRole("button", { name: "Add custom connector" }),
    );
    fireEvent.change(screen.getByPlaceholderText("Connector label"), {
        target: { value: "Drive" },
    });
    fireEvent.change(
        screen.getByPlaceholderText("https://mcp.example.com/mcp"),
        { target: { value: "https://drivemcp.googleapis.com/mcp" } },
    );

    await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Connect" }));
        await flushMicrotasks();
    });

    // Consent screen wording confirms we reached the auth step.
    expect(screen.getByText(/Authentication required/i)).toBeTruthy();

    // First poll fires at 1.5s.
    await act(async () => {
        await vi.advanceTimersByTimeAsync(1500);
    });
    expect(vi.mocked(getMcpConnector).mock.calls.length).toBeGreaterThanOrEqual(
        1,
    );
}

describe("ConnectorsPage OAuth poll cancellation", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.useFakeTimers();
        vi.mocked(listMcpConnectors).mockResolvedValue([]);
        vi.mocked(createMcpConnector).mockResolvedValue({
            connector: makeSummary(),
            oauthRequired: true,
        });
        vi.mocked(deleteMcpConnector).mockResolvedValue(undefined);
        vi.mocked(refreshMcpConnectorTools).mockResolvedValue(makeSummary());
        vi.mocked(startMcpConnectorOAuth).mockResolvedValue({
            authorizationUrl: "https://auth.example/authorize",
            alreadyAuthorized: false,
            callbackOrigin: "https://api.example",
        });
        // Authorization never completes, so the poll keeps running until
        // something cancels it.
        vi.mocked(getMcpConnector).mockResolvedValue(
            makeSummary({ oauthConnected: false }),
        );

        // The flow opens a popup; hand back a controllable stub.
        vi.spyOn(window, "open").mockReturnValue({
            location: { href: "" },
            close: vi.fn(),
            closed: false,
        } as unknown as Window);
    });

    afterEach(() => {
        cleanup();
        vi.useRealTimers();
    });

    it("stops polling when the component unmounts mid-authorization", async () => {
        await reachAuthStepAndFirstPoll();
        const callsBefore = vi.mocked(getMcpConnector).mock.calls.length;

        cleanup(); // unmount

        await act(async () => {
            await vi.advanceTimersByTimeAsync(10_000);
        });

        // No further authenticated reads after unmount — the AbortController in
        // the unmount cleanup tore the poll down.
        expect(vi.mocked(getMcpConnector).mock.calls.length).toBe(callsBefore);
    });

    it("stops polling and closes the modal when the user cancels", async () => {
        await reachAuthStepAndFirstPoll();
        const callsBefore = vi.mocked(getMcpConnector).mock.calls.length;

        await act(async () => {
            fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
            await flushMicrotasks();
        });

        // Modal left the auth step.
        expect(screen.queryByText(/Authentication required/i)).toBeNull();

        await act(async () => {
            await vi.advanceTimersByTimeAsync(10_000);
        });

        expect(vi.mocked(getMcpConnector).mock.calls.length).toBe(callsBefore);
    });

    it("lets the user cancel a stuck reconnect instead of waiting out the timeout", async () => {
        // The details modal's Refresh flow reuses the same OAuth popup wait as
        // the add flow, but used to offer no way out: with COOP hiding the
        // popup's fate, closing the consent window left the Refresh button
        // stuck busy for the full five-minute timeout.
        vi.mocked(listMcpConnectors).mockResolvedValue([makeSummary()]);
        vi.mocked(refreshMcpConnectorTools).mockRejectedValueOnce(
            new MikeApiError({
                message: "Authorization required.",
                status: 409,
                code: "oauth_required",
            }),
        );
        render(<ConnectorsPage />);
        await act(async () => {
            await flushMicrotasks();
        });

        // The card itself opens the modal: there is no per-card Details button.
        expect(screen.queryByRole("button", { name: "Details" })).toBeNull();

        await act(async () => {
            fireEvent.click(screen.getByText("Drive"));
            await flushMicrotasks();
        });

        expect(document.querySelector("[data-connector-placeholder]")).toBeTruthy();

        // A custom connector opens on Details; the tool list and its Refresh
        // live behind the Tools tab.
        await act(async () => {
            fireEvent.click(screen.getByRole("button", { name: "Tools" }));
            await flushMicrotasks();
        });

        // Refresh hits the oauth_required branch and starts the popup wait.
        await act(async () => {
            fireEvent.click(screen.getByRole("button", { name: /refresh/i }));
            await flushMicrotasks();
        });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(1500);
        });
        const callsBefore = vi.mocked(getMcpConnector).mock.calls.length;
        expect(callsBefore).toBeGreaterThanOrEqual(1);

        // The reconnect flow now surfaces a Cancel affordance; use it.
        await act(async () => {
            fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
            await flushMicrotasks();
        });

        // The poll is torn down…
        await act(async () => {
            await vi.advanceTimersByTimeAsync(10_000);
        });
        expect(vi.mocked(getMcpConnector).mock.calls.length).toBe(callsBefore);

        // …the button is immediately usable again, and a deliberate cancel is
        // not surfaced as an error.
        const refreshButton = screen.getByRole("button", {
            name: /refresh/i,
        }) as HTMLButtonElement;
        expect(refreshButton.disabled).toBe(false);
        expect(screen.queryByText(/cancelled/i)).toBeNull();
    });

    it("opens a preset-free custom connector form with modal inputs", async () => {
        render(<ConnectorsPage />);
        await act(async () => {
            await flushMicrotasks();
        });

        fireEvent.click(
            screen.getByRole("button", { name: "Add custom connector" }),
        );

        expect(screen.getByText("New Custom Connector")).toBeTruthy();
        expect(
            screen.queryByRole("button", { name: /slack mcp\.slack\.com/i }),
        ).toBeNull();
        const nameInput = screen.getByPlaceholderText("Connector label");
        const urlInput = screen.getByPlaceholderText(
            "https://mcp.example.com/mcp",
        );
        expect((nameInput as HTMLInputElement).value).toBe("");
        expect((urlInput as HTMLInputElement).value).toBe("");
        expect(nameInput.className).toContain("liquid-glass-subtle");
        expect(urlInput.className).toContain("liquid-glass-subtle");
    });

    it("surfaces custom connector failures in the warning popup", async () => {
        vi.mocked(createMcpConnector).mockRejectedValueOnce(
            new MikeApiError({
                message: "The connector URL could not be reached.",
                status: 400,
                code: "invalid_connector",
            }),
        );

        render(<ConnectorsPage />);
        await act(async () => {
            await flushMicrotasks();
        });
        fireEvent.click(
            screen.getByRole("button", { name: "Add custom connector" }),
        );
        fireEvent.change(screen.getByPlaceholderText("Connector label"), {
            target: { value: "Custom" },
        });
        fireEvent.change(
            screen.getByPlaceholderText("https://mcp.example.com/mcp"),
            { target: { value: "https://custom.example/mcp" } },
        );

        await act(async () => {
            fireEvent.click(screen.getByRole("button", { name: "Connect" }));
            await flushMicrotasks();
        });

        const warning = screen.getByRole("alert");
        expect(warning.textContent).toContain("Could not add connector");
        expect(warning.textContent).toContain(
            "The connector URL could not be reached.",
        );
        expect(
            screen.queryByRole("link", {
                name: "Open connector setup guide",
            }),
        ).toBeNull();
    });

    it("keeps an incomplete connector visible when client cleanup fails", async () => {
        const connector = makeSummary({
            name: "Custom",
            serverUrl: "https://custom.example/mcp",
        });
        vi.mocked(createMcpConnector).mockResolvedValueOnce({
            connector,
            oauthRequired: true,
        });
        vi.mocked(startMcpConnectorOAuth).mockRejectedValueOnce(
            new Error("Authorization failed"),
        );
        vi.mocked(deleteMcpConnector).mockRejectedValueOnce(
            new Error("Delete failed"),
        );

        render(<ConnectorsPage />);
        await act(async () => {
            await flushMicrotasks();
        });
        fireEvent.click(
            screen.getByRole("button", { name: "Add custom connector" }),
        );
        fireEvent.change(screen.getByPlaceholderText("Connector label"), {
            target: { value: "Custom" },
        });
        fireEvent.change(
            screen.getByPlaceholderText("https://mcp.example.com/mcp"),
            { target: { value: "https://custom.example/mcp" } },
        );

        await act(async () => {
            fireEvent.click(screen.getByRole("button", { name: "Connect" }));
            await flushMicrotasks();
        });

        expect(screen.getByRole("alert").textContent).toContain(
            "could not be removed",
        );
        expect(
            screen.getByRole("switch", { name: "Custom connector" }),
        ).toBeTruthy();
    });

    it("reloads Installed when backend cleanup leaves a connector behind", async () => {
        const connector = makeSummary({
            name: "Retained connector",
            serverUrl: "https://retained.example/mcp",
        });
        vi.mocked(listMcpConnectors)
            .mockResolvedValueOnce([])
            .mockResolvedValueOnce([connector]);
        vi.mocked(createMcpConnector).mockRejectedValueOnce(
            new MikeApiError({
                message:
                    "Connector validation failed, and the incomplete connector could not be removed. Remove it from Installed before trying again.",
                status: 409,
                code: "connector_cleanup_failed",
            }),
        );

        render(<ConnectorsPage />);
        await act(async () => {
            await flushMicrotasks();
        });
        fireEvent.click(
            screen.getByRole("button", { name: "Add custom connector" }),
        );
        fireEvent.change(screen.getByPlaceholderText("Connector label"), {
            target: { value: "Retained connector" },
        });
        fireEvent.change(
            screen.getByPlaceholderText("https://mcp.example.com/mcp"),
            { target: { value: "https://retained.example/mcp" } },
        );

        await act(async () => {
            fireEvent.click(screen.getByRole("button", { name: "Connect" }));
            await flushMicrotasks();
        });

        expect(listMcpConnectors).toHaveBeenCalledTimes(2);
        expect(
            screen.getByRole("switch", { name: "Retained connector connector" }),
        ).toBeTruthy();
    });
});

describe("ConnectorsPage operator setup guidance", () => {
    const popupClose = vi.fn();

    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(listMcpConnectors).mockResolvedValue([]);
        vi.mocked(startMcpConnectorOAuth).mockResolvedValue({
            authorizationUrl: null,
            alreadyAuthorized: true,
            callbackOrigin: "https://api.example",
        });
        vi.spyOn(window, "open").mockReturnValue({
            location: { href: "" },
            close: vi.fn(),
            closed: false,
        } as unknown as Window);
        vi.spyOn(window, "open").mockReturnValue({
            location: { href: "" },
            close: popupClose,
            closed: false,
        } as unknown as Window);
    });

    afterEach(() => {
        cleanup();
    });

    it("shows provider setup guidance before a Slack connector is installed", async () => {
        // The create endpoint performs this deployment check before inserting
        // a row, so the client never refreshes tools or opens an OAuth popup.
        const instructions =
            "Slack MCP requires administrator setup because Slack does not support dynamic client registration.";
        vi.mocked(createMcpConnector).mockRejectedValue(
            new MikeApiError({
                message: instructions,
                status: 400,
                code: "connector_setup_required",
            }),
        );

        render(<ConnectorsPage />);
        await act(async () => {
            await flushMicrotasks();
        });
        await act(async () => {
            fireEvent.click(
                screen.getByRole("button", { name: "Add Slack connector" }),
            );
            await flushMicrotasks();
        });

        const notice = screen.getByRole("alert");
        expect(notice.textContent).toContain("Could not add connector");
        expect(notice.textContent).toContain("administrator setup");
        expect(notice.textContent).not.toContain("localhost");
        expect(
            screen.getByRole("link", { name: "Open connector setup guide" }),
        ).toHaveAttribute(
            "href",
            "https://github.com/open-legal-products/mike/blob/main/docs/connectors.md#slack",
        );
        expect(refreshMcpConnectorTools).not.toHaveBeenCalled();
        expect(startMcpConnectorOAuth).not.toHaveBeenCalled();
        expect(deleteMcpConnector).not.toHaveBeenCalled();
        // Discover never opens the custom connector modal and no connector
        // was inserted to appear in Installed.
        expect(screen.queryByText(/failed to add connector/i)).toBeNull();
        expect(screen.queryByText("New Custom Connector")).toBeNull();
        expect(
            screen.queryByRole("button", { name: /delete connector/i }),
        ).toBeNull();
        expect(window.open).not.toHaveBeenCalled();
        expect(popupClose).not.toHaveBeenCalled();
    });
});

describe("ConnectorsPage suggested connectors", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.useRealTimers();
        vi.mocked(listMcpConnectors).mockResolvedValue([]);
        vi.mocked(startMcpConnectorOAuth).mockResolvedValue({
            authorizationUrl: null,
            alreadyAuthorized: true,
            callbackOrigin: "https://api.example",
        });
        vi.spyOn(window, "open").mockReturnValue({
            location: { href: "" },
            close: vi.fn(),
            closed: false,
        } as unknown as Window);
    });

    afterEach(() => {
        cleanup();
    });

    it("adds Legal Data Hunter through Discover and the existing OAuth flow", async () => {
        const connector = makeSummary({
            id: "ldh-1",
            name: "Legal Data Hunter",
            serverUrl: "https://legaldatahunter.com/mcp",
            authType: "oauth",
        });
        vi.mocked(createMcpConnector).mockResolvedValue({ connector, oauthRequired: true });
        vi.mocked(refreshMcpConnectorTools).mockResolvedValue({ ...connector, oauthConnected: true });
        vi.mocked(getMcpConnector).mockResolvedValue({ ...connector, oauthConnected: true });

        render(<ConnectorsPage />);
        await act(async () => { await flushMicrotasks(); });
        await act(async () => {
            fireEvent.click(screen.getByRole("button", { name: "Add Legal Data Hunter connector" }));
            await flushMicrotasks();
        });

        expect(createMcpConnector).toHaveBeenCalledWith(
            {
                name: "Legal Data Hunter",
                serverUrl: "https://legaldatahunter.com/mcp",
                bearerToken: null,
            },
            "personal",
        );
        expect(startMcpConnectorOAuth).toHaveBeenCalledWith("ldh-1");
        expect(refreshMcpConnectorTools).toHaveBeenCalledWith("ldh-1");
        expect(screen.queryByRole("button", { name: "Add Legal Data Hunter connector" })).toBeNull();
        expect(screen.getByRole("switch", { name: "Legal Data Hunter connector" })).toBeInTheDocument();
        expect(screen.queryByText("New Custom Connector")).toBeNull();
        expect(screen.getByRole("region", { name: "Legal Data Hunter connector" }).querySelector(".lucide-scale")).not.toBeNull();

        await act(async () => {
            fireEvent.click(screen.getByText("Legal Data Hunter"));
            await flushMicrotasks();
        });
        expect(getMcpConnector).toHaveBeenCalledWith("ldh-1");
        const dialog = screen.getByRole("dialog");
        expect(within(dialog).getByRole("switch", { name: "Read-only" })).toBeInTheDocument();
        expect(within(dialog).getByRole("button", { name: "Refresh" })).toBeInTheDocument();
        expect(within(dialog).queryByRole("button", { name: "Details" })).toBeNull();
    });

    it("recognizes an existing Legal Data Hunter connector without reprovisioning it", async () => {
        vi.mocked(listMcpConnectors).mockResolvedValue([
            makeSummary({ name: "My legal research", serverUrl: "https://legaldatahunter.com/mcp/" }),
        ]);
        render(<ConnectorsPage />);
        await act(async () => { await flushMicrotasks(); });
        expect(screen.queryByRole("button", { name: "Add Legal Data Hunter connector" })).toBeNull();
        expect(screen.getByRole("switch", { name: "My legal research connector" })).toBeInTheDocument();
        expect(createMcpConnector).not.toHaveBeenCalled();
        expect(startMcpConnectorOAuth).not.toHaveBeenCalled();
    });

    it("adds the Notion preset with one click", async () => {
        const notion = makeSummary({
            id: "notion-1",
            name: "Notion",
            serverUrl: "https://mcp.notion.com/mcp",
            authType: "none",
        });
        vi.mocked(createMcpConnector).mockResolvedValue({
            connector: notion,
            oauthRequired: true,
        });
        vi.mocked(refreshMcpConnectorTools).mockResolvedValue(notion);

        render(<ConnectorsPage />);
        await act(async () => {
            await flushMicrotasks();
        });

        const configuredHeading = screen.getByRole("heading", {
            name: "Installed",
        });
        const suggestedHeading = screen.getByRole("heading", {
            name: "Discover",
        });
        expect(
            configuredHeading.compareDocumentPosition(suggestedHeading) &
                Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();

        await act(async () => {
            fireEvent.click(
                screen.getByRole("button", {
                    name: "Add Notion connector",
                }),
            );
            await flushMicrotasks();
        });

        expect(createMcpConnector).toHaveBeenCalledWith(
            {
                name: "Notion",
                serverUrl: "https://mcp.notion.com/mcp",
                bearerToken: null,
            },
            "personal",
        );
        expect(startMcpConnectorOAuth).toHaveBeenCalledWith("notion-1");
        expect(refreshMcpConnectorTools).toHaveBeenCalledTimes(1);
        expect(screen.queryByText("Connector added")).toBeNull();
        // Once installed, the preset leaves Discover.
        expect(
            screen.queryByRole("button", { name: "Add Notion connector" }),
        ).toBeNull();
    });

    it("adds the Airtable DCR preset with one click", async () => {
        const airtable = makeSummary({
            id: "airtable-1",
            name: "Airtable",
            serverUrl: "https://mcp.airtable.com/mcp",
            authType: "oauth",
        });
        vi.mocked(createMcpConnector).mockResolvedValue({
            connector: airtable,
            oauthRequired: true,
        });
        vi.mocked(refreshMcpConnectorTools).mockResolvedValue(airtable);

        render(<ConnectorsPage />);
        await act(async () => {
            await flushMicrotasks();
        });

        await act(async () => {
            fireEvent.click(
                screen.getByRole("button", {
                    name: "Add Airtable connector",
                }),
            );
            await flushMicrotasks();
        });

        expect(createMcpConnector).toHaveBeenCalledWith(
            {
                name: "Airtable",
                serverUrl: "https://mcp.airtable.com/mcp",
                bearerToken: null,
            },
            "personal",
        );
        expect(startMcpConnectorOAuth).toHaveBeenCalledWith("airtable-1");
        expect(refreshMcpConnectorTools).toHaveBeenCalledTimes(1);
        // Once installed, the preset leaves Discover.
        expect(
            screen.queryByRole("button", { name: "Add Airtable connector" }),
        ).toBeNull();
    });

    it("adds the Linear DCR preset with one click", async () => {
        const linear = makeSummary({
            id: "linear-1",
            name: "Linear",
            serverUrl: "https://mcp.linear.app/mcp",
            authType: "oauth",
        });
        vi.mocked(createMcpConnector).mockResolvedValue({
            connector: linear,
            oauthRequired: true,
        });
        vi.mocked(refreshMcpConnectorTools).mockResolvedValue({
            ...linear,
            oauthConnected: true,
        });
        vi.mocked(startMcpConnectorOAuth).mockResolvedValue({
            authorizationUrl: null,
            alreadyAuthorized: true,
            callbackOrigin: "https://api.example",
        });
        const popupClose = vi.fn();
        vi.spyOn(window, "open").mockReturnValue({
            location: { href: "" },
            close: popupClose,
            closed: false,
        } as unknown as Window);

        render(<ConnectorsPage />);
        await act(async () => {
            await flushMicrotasks();
        });

        await act(async () => {
            fireEvent.click(
                screen.getByRole("button", {
                    name: "Add Linear connector",
                }),
            );
            await flushMicrotasks();
        });

        expect(createMcpConnector).toHaveBeenCalledWith(
            {
                name: "Linear",
                serverUrl: "https://mcp.linear.app/mcp",
                bearerToken: null,
            },
            "personal",
        );
        expect(startMcpConnectorOAuth).toHaveBeenCalledWith("linear-1");
        expect(popupClose).toHaveBeenCalled();
        expect(screen.queryByText("New Custom Connector")).toBeNull();
        // Once installed, the preset leaves Discover.
        expect(
            screen.queryByRole("button", { name: "Add Linear connector" }),
        ).toBeNull();
    });

    it("does not offer to add a preset that is already configured", async () => {
        vi.mocked(listMcpConnectors).mockResolvedValue([
            makeSummary({
                name: "My Notion",
                serverUrl: "https://mcp.notion.com/mcp/",
            }),
        ]);

        render(<ConnectorsPage />);
        await act(async () => {
            await flushMicrotasks();
        });

        // Once installed, the preset leaves Discover.
        expect(
            screen.queryByRole("button", { name: "Add Notion connector" }),
        ).toBeNull();
        expect(createMcpConnector).not.toHaveBeenCalled();
        expect(
            screen.getByRole("switch", { name: "My Notion connector" }),
        ).toBeTruthy();
        expect(screen.queryByText("Enabled")).toBeNull();
        expect(screen.queryByText("Disabled")).toBeNull();

        fireEvent.keyDown(
            screen.getByRole("switch", { name: "My Notion connector" }),
            { key: " " },
        );
        expect(getMcpConnector).not.toHaveBeenCalled();
    });
});

describe("ConnectorsPage details autosave", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.useFakeTimers();
        vi.mocked(listMcpConnectors).mockResolvedValue([makeSummary()]);
        vi.mocked(getMcpConnector).mockResolvedValue(makeSummary());
        vi.mocked(refreshMcpConnectorTools).mockResolvedValue(makeSummary());
    });

    afterEach(() => {
        vi.useRealTimers();
        cleanup();
    });

    async function openDetailsAndRename(name: string) {
        render(<ConnectorsPage />);
        await act(async () => {
            await flushMicrotasks();
        });
        await act(async () => {
            fireEvent.click(screen.getByText("Drive"));
            await flushMicrotasks();
        });
        fireEvent.change(screen.getByPlaceholderText("Connector label"), {
            target: { value: name },
        });
    }

    it("commits a settled edit without a Save button", async () => {
        vi.mocked(updateMcpConnector).mockResolvedValue(
            makeSummary({
                name: "Renamed",
                serverUrl: "https://custom.example/mcp",
            }),
        );

        await openDetailsAndRename("Renamed");

        // The footer offers Delete only; the edit commits on its own.
        expect(screen.queryByRole("button", { name: /^Save/ })).toBeNull();
        expect(updateMcpConnector).not.toHaveBeenCalled();

        await act(async () => {
            await vi.advanceTimersByTimeAsync(1500);
            await flushMicrotasks();
        });

        expect(updateMcpConnector).toHaveBeenCalledWith(
            "connector-1",
            expect.objectContaining({ name: "Renamed" }),
        );
    });

    it("preserves edits made while an autosave request is in flight", async () => {
        let resolveSave!: (connector: McpConnectorSummary) => void;
        vi.mocked(updateMcpConnector).mockImplementation(
            () =>
                new Promise((resolve) => {
                    resolveSave = resolve;
                }),
        );

        await openDetailsAndRename("First edit");
        await act(async () => {
            await vi.advanceTimersByTimeAsync(1500);
        });
        expect(updateMcpConnector).toHaveBeenCalledTimes(1);

        fireEvent.change(screen.getByPlaceholderText("Connector label"), {
            target: { value: "Newer edit" },
        });
        await act(async () => {
            resolveSave(makeSummary({ name: "First edit" }));
            await flushMicrotasks();
        });

        expect(
            (screen.getByPlaceholderText("Connector label") as HTMLInputElement)
                .value,
        ).toBe("Newer edit");
    });

    it("waits for custom headers to become valid JSON before autosaving", async () => {
        vi.mocked(updateMcpConnector).mockResolvedValue(
            makeSummary({ name: "Renamed" }),
        );
        await openDetailsAndRename("Renamed");
        fireEvent.change(screen.getByPlaceholderText('{"X-API-Key":"secret"}'), {
            target: { value: '{"X-API-Key":' },
        });

        await act(async () => {
            await vi.advanceTimersByTimeAsync(1500);
        });
        expect(updateMcpConnector).not.toHaveBeenCalled();
        expect(screen.queryByRole("alert")).toBeNull();

        fireEvent.change(screen.getByPlaceholderText('{"X-API-Key":"secret"}'), {
            target: { value: '{"X-API-Key":"secret"}' },
        });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(1500);
            await flushMicrotasks();
        });
        expect(updateMcpConnector).toHaveBeenCalledTimes(1);
    });
});

describe("ConnectorsPage tool permissions", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });
    afterEach(() => cleanup());

    it("shows each MCP tool's permission, its default, and saves a new one", async () => {
        const user = userEvent.setup();
        const tool = (permission: "allow" | "ask" | "never", permissionChosen: boolean) => ({
            id: "tool-1",
            toolName: "send_message",
            openaiToolName: "mcp_c_send_message",
            title: "Send message",
            description: null,
            enabled: permission !== "never",
            readOnly: false,
            destructive: false,
            write: true,
            permission,
            permissionChosen,
            lastSeenAt: "2026-12-23T00:00:00Z",
        });
        const withTool = (permission: "allow" | "ask" | "never", permissionChosen: boolean) =>
            makeSummary({
                serverUrl: "https://mcp.example.com/mcp",
                tools: [tool(permission, permissionChosen)],
                toolCount: 1,
            });
        vi.mocked(listMcpConnectors).mockResolvedValue([withTool("ask", false)]);
        vi.mocked(getMcpConnector).mockResolvedValue(withTool("ask", false));
        vi.mocked(setMcpToolPermission)
            .mockResolvedValueOnce(withTool("ask", true))
            .mockResolvedValueOnce(withTool("ask", false));
        render(<ConnectorsPage />);

        await user.click(await screen.findByText("Drive"));
        await user.click(await screen.findByRole("button", { name: "Tools" }));
        expect(screen.getByText(/By default, Mike asks you before a tool changes data/)).toBeInTheDocument();
        expect(screen.queryByRole("switch", { name: "Ask for permission for write actions" })).toBeNull();
        // No choice yet: a write asks by default.
        await user.click(await screen.findByRole("button", { name: "Send message: Default: Ask" }));
        expect(screen.getByRole("menuitemradio", { name: "Default: Ask" })).toHaveAttribute("aria-checked", "true");
        // Ask by name is a choice of its own.
        await user.click(screen.getByRole("menuitemradio", { name: "Ask" }));
        expect(setMcpToolPermission).toHaveBeenLastCalledWith("connector-1", "tool-1", "ask");

        await user.click(await screen.findByRole("button", { name: "Send message: Ask" }));
        await user.click(screen.getByRole("menuitemradio", { name: "Default: Ask" }));
        expect(setMcpToolPermission).toHaveBeenLastCalledWith("connector-1", "tool-1", "default");
        expect(await screen.findByRole("button", { name: "Send message: Default: Ask" })).toBeEnabled();
    });

    it("shows a failed MCP permission change above the Manage dialog", async () => {
        const user = userEvent.setup();
        const connector = makeSummary({
            serverUrl: "https://mcp.example.com/mcp",
            toolCount: 1,
            tools: [
                {
                    id: "tool-1",
                    toolName: "send_message",
                    openaiToolName: "mcp_c_send_message",
                    title: "Send message",
                    description: null,
                    enabled: true,
                    readOnly: false,
                    destructive: false,
                    write: true,
                    permission: "ask",
                    permissionChosen: false,
                    lastSeenAt: "2026-12-23T00:00:00Z",
                },
            ],
        });
        vi.mocked(listMcpConnectors).mockResolvedValue([connector]);
        vi.mocked(getMcpConnector).mockResolvedValue(connector);
        vi.mocked(setMcpToolPermission).mockRejectedValue(new Error("network down"));
        render(<ConnectorsPage />);

        await user.click(await screen.findByText("Drive"));
        await user.click(await screen.findByRole("button", { name: "Tools" }));
        await user.click(await screen.findByRole("button", { name: "Send message: Default: Ask" }));
        await user.click(screen.getByRole("menuitemradio", { name: "Always allow" }));

        expect(await screen.findByText("Connector update failed")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Send message: Default: Ask" })).toBeInTheDocument();
    });
});

const driveTools = [
    {
        name: "google_drive_search",
        title: "Search files",
        description: "Search Drive.",
        write: false,
        enabled: true,
        permission: "allow" as const,
        permissionChosen: false,
    },
];

describe("Google Drive connection lifecycle", () => {
    const ready = {
        writeEnabled: false,
        available: true,
        connected: false,
        scope: null,
        configured: true,
        schemaReady: true,
        redirectUri: null,
        enabled: true,
        pickerAvailable: false,
        tools: driveTools,
    };
    const state = "a".repeat(32);

    it("shows Drive's tool permissions with their defaults and saves a choice", async () => {
        vi.useRealTimers();
        const user = userEvent.setup();
        const trash = { name: "google_drive_trash_file", title: "Move to Trash", description: "Trash a file.", write: true, enabled: true, permission: "ask" as const, permissionChosen: false };
        const status = {
            ...ready, connected: true, writeEnabled: true, grantId: "drive-grant",
            tools: [...driveTools, trash],
        };
        vi.mocked(getGoogleDriveStatus).mockResolvedValue(status);
        vi.mocked(setGoogleDriveToolPermission).mockResolvedValue({
            ...status,
            tools: [driveTools[0], { ...trash, permission: "allow" as const, permissionChosen: true }],
        });
        render(<ConnectorsPage />);
        await act(flushMicrotasks);
        await user.click(screen.getByRole("button", { name: "Manage Google Drive" }));
        const dialog = within(screen.getByRole("dialog"));
        // No write-approval switch: the per-tool menu is the only setting.
        expect(dialog.queryByRole("switch", { name: "Ask for permission for write actions" })).toBeNull();
        expect(dialog.getByText(/By default, Mike asks you before a tool changes data/)).toBeInTheDocument();
        expect(dialog.getByRole("button", { name: "Search files: Default: Always allow" })).toBeInTheDocument();
        await user.click(dialog.getByRole("button", { name: "Move to Trash: Default: Ask" }));
        await user.click(screen.getByRole("menuitemradio", { name: "Always allow" }));
        expect(setGoogleDriveToolPermission).toHaveBeenLastCalledWith("google_drive_trash_file", "allow", "personal");
        await user.click(await dialog.findByRole("button", { name: "Move to Trash: Always allow" }));
        await user.click(screen.getByRole("menuitemradio", { name: "Never" }));
        expect(setGoogleDriveToolPermission).toHaveBeenLastCalledWith("google_drive_trash_file", "never", "personal");
    });

    it("offers Add files from Google Drive only when the server can open the Picker", async () => {
        const addFiles = { name: "Add files from Google Drive" };
        vi.mocked(getGoogleDriveStatus).mockResolvedValue({ ...ready, connected: true });
        render(<ConnectorsPage />);
        await act(flushMicrotasks);
        fireEvent.click(screen.getByRole("button", { name: "Manage Google Drive" }));
        expect(within(screen.getByRole("dialog")).queryByRole("button", addFiles)).toBeNull();
        cleanup();

        vi.mocked(getGoogleDriveStatus).mockResolvedValue({ ...ready, connected: true, pickerAvailable: true });
        render(<ConnectorsPage />);
        await act(flushMicrotasks);
        fireEvent.click(screen.getByRole("button", { name: "Manage Google Drive" }));
        expect(within(screen.getByRole("dialog")).getByRole("button", addFiles)).toHaveAttribute("type", "button");
    });

    let popup: { location: { href: string }; close: ReturnType<typeof vi.fn> };

    beforeEach(() => {
        vi.clearAllMocks();
        vi.useFakeTimers();
        vi.mocked(listMcpConnectors).mockResolvedValue([]);
        vi.mocked(getGoogleDriveStatus).mockResolvedValue(ready);
        vi.mocked(startGoogleDriveOAuth).mockResolvedValue({
            authorizationUrl: `https://accounts.google.com/authorize?state=${state}`,
        });
        vi.mocked(cancelGoogleDriveOAuth).mockResolvedValue(undefined);
        vi.mocked(disconnectGoogleDrive).mockResolvedValue(undefined);
        popup = { location: { href: "" }, close: vi.fn() };
        vi.spyOn(window, "open").mockReturnValue(popup as unknown as Window);
    });

    afterEach(() => {
        cleanup();
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    const discover = () =>
        within(screen.getByRole("region", { name: "Discover" }));
    const installed = () =>
        within(screen.getByRole("region", { name: "Installed" }));

    async function clickAdd() {
        render(<ConnectorsPage />);
        await act(flushMicrotasks);
        await act(async () => {
            fireEvent.click(
                discover().getByRole("button", {
                    name: "Add Google Drive connector",
                }),
            );
            await flushMicrotasks();
        });
    }

    it("shows the server's setup steps in the same warning as Slack", async () => {
        vi.mocked(startGoogleDriveOAuth).mockRejectedValue(
            new MikeApiError({
                message:
                    "Google Drive needs an OAuth client. Register http://localhost:3000/api/user/integrations/google-drive/oauth/callback.",
                status: 400,
                code: "connector_setup_required",
            }),
        );
        await clickAdd();

        expect(screen.getByText("Could not add connector")).toBeTruthy();
        expect(
            screen.getByText(
                /Google Drive needs an OAuth client\. Register http:\/\/localhost:3000/,
            ),
        ).toBeTruthy();
        expect(
            screen.getByRole("link", { name: /setup guide/i }),
        ).toHaveAttribute("href", expect.stringContaining("google-workspace.md#google-drive"));
        // The blank window opened for the flow is closed again.
        expect(popup.close).toHaveBeenCalled();
        expect(
            discover().getByRole("button", {
                name: "Add Google Drive connector",
            }),
        ).toBeEnabled();
    });

    it("names the missing migration without contacting Google", async () => {
        vi.mocked(getGoogleDriveStatus).mockResolvedValue({
            ...ready,
            schemaReady: false,
        });
        await clickAdd();

        expect(screen.getByText("Could not add connector")).toBeTruthy();
        expect(
            screen.getByText(/apply the Google Drive database migration/i),
        ).toBeTruthy();
        expect(startGoogleDriveOAuth).not.toHaveBeenCalled();
        expect(window.open).not.toHaveBeenCalled();
    });

    it("shows Adding, then Cancel, and moves from Discover to Installed like Slack", async () => {
        let resolveStart!: (value: { authorizationUrl: string }) => void;
        vi.mocked(startGoogleDriveOAuth).mockReturnValue(
            new Promise((resolve) => {
                resolveStart = resolve;
            }),
        );
        await clickAdd();
        expect(
            discover().getByRole("button", {
                name: "Add Google Drive connector",
            }),
        ).toHaveTextContent("Adding...");
        await act(async () => {
            resolveStart({
                authorizationUrl: `https://accounts.google.com/authorize?state=${state}`,
            });
            await flushMicrotasks();
        });
        expect(
            discover().getByRole("button", {
                name: "Cancel Google Drive authorization",
            }),
        ).toHaveTextContent("Cancel");

        vi.mocked(getGoogleDriveStatus).mockResolvedValue({
            ...ready,
            connected: true,
        });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(1500);
            await flushMicrotasks();
        });

        expect(cancelGoogleDriveOAuth).not.toHaveBeenCalled();
        expect(
            discover().queryByRole("button", {
                name: "Add Google Drive connector",
            }),
        ).toBeNull();
        expect(
            installed().getByRole("switch", { name: "Google Drive connector" }),
        ).toHaveAttribute("aria-checked", "true");
        expect(screen.queryByText("No connectors yet.")).toBeNull();

        // Manage opens the same dialog as Slack: tools and Delete.
        await act(async () => {
            fireEvent.click(
                installed().getByRole("button", {
                    name: "Manage Google Drive",
                }),
            );
            await flushMicrotasks();
        });
        const dialog = within(screen.getByRole("dialog"));
        expect(dialog.getByText("Search files")).toBeTruthy();
        expect(
            dialog.getByRole("button", { name: "Search files: Default: Always allow" }),
        ).toBeTruthy();
        vi.mocked(getGoogleDriveStatus).mockResolvedValue(ready);
        await act(async () => {
            fireEvent.click(screen.getByRole("button", { name: "Delete" }));
            await flushMicrotasks();
        });
        expect(disconnectGoogleDrive).toHaveBeenCalledOnce();
        expect(screen.queryByRole("dialog")).toBeNull();
        expect(
            discover().getByRole("button", {
                name: "Add Google Drive connector",
            }),
        ).toBeEnabled();
    });

    it("cancels the server-side attempt and stops polling, without an error", async () => {
        await clickAdd();
        await act(async () => {
            fireEvent.click(
                discover().getByRole("button", {
                    name: "Cancel Google Drive authorization",
                }),
            );
            await vi.advanceTimersByTimeAsync(0);
            await flushMicrotasks();
        });
        expect(cancelGoogleDriveOAuth).toHaveBeenCalledWith(state, "personal");
        expect(screen.queryByText("Could not add connector")).toBeNull();
        const count = vi.mocked(getGoogleDriveStatus).mock.calls.length;
        await act(async () => {
            await vi.advanceTimersByTimeAsync(10000);
        });
        expect(getGoogleDriveStatus).toHaveBeenCalledTimes(count);
        expect(
            discover().getByRole("button", {
                name: "Add Google Drive connector",
            }),
        ).toBeEnabled();
    });

    it("shows a completed connection if consent wins the cancellation race", async () => {
        await clickAdd();
        vi.mocked(getGoogleDriveStatus).mockResolvedValue({
            ...ready,
            connected: true,
        });
        await act(async () => {
            fireEvent.click(
                discover().getByRole("button", {
                    name: "Cancel Google Drive authorization",
                }),
            );
            await vi.advanceTimersByTimeAsync(0);
            await flushMicrotasks();
        });
        expect(
            installed().getByRole("button", { name: "Manage Google Drive" }),
        ).toBeTruthy();
    });

    it("hides unexpected connection errors", async () => {
        vi.mocked(startGoogleDriveOAuth).mockRejectedValue(
            new Error("internal-sentinel"),
        );
        await clickAdd();
        expect(screen.getByText("Could not add connector")).toBeTruthy();
        expect(screen.queryByText(/internal-sentinel/)).toBeNull();
    });

    it("reports a status outage honestly", async () => {
        vi.mocked(getGoogleDriveStatus).mockRejectedValue(
            new Error("internal-sentinel"),
        );
        await clickAdd();
        expect(
            screen.getByText(/Could not load Google Drive\. Reload this page/),
        ).toBeTruthy();
        expect(screen.queryByText(/internal-sentinel/)).toBeNull();
        expect(window.open).not.toHaveBeenCalled();
    });

    it("turns an installed Google connector off from its card", async () => {
        vi.mocked(getGoogleDriveStatus).mockResolvedValue({
            ...ready,
            connected: true,
        });
        vi.mocked(updateGoogleDriveSettings).mockResolvedValue({
            ...ready,
            connected: true,
            enabled: false,
        });
        render(<ConnectorsPage />);
        await act(flushMicrotasks);
        await act(async () => {
            fireEvent.click(
                installed().getByRole("switch", {
                    name: "Google Drive connector",
                }),
            );
            await flushMicrotasks();
        });
        expect(updateGoogleDriveSettings).toHaveBeenCalledWith(
            { enabled: false },
            "personal",
        );
        expect(
            installed().getByRole("switch", { name: "Google Drive connector" }),
        ).toHaveAttribute("aria-checked", "false");
    });
});

describe("Connector tool permissions", () => {
    const gmailStatus: GoogleWorkspaceStatus = {
        configured: true,
        available: true,
        schemaReady: true,
        connected: true,
        writeEnabled: true,
        enabled: true,
        accountEmail: "a.very.long.mailbox.name.for.testing@example-law-firm.com",
        grantId: "g1",
        redirectUri: null,
        tools: [
            {
                name: "gmail_search",
                title: "Search email",
                description: "Search email.",
                write: false,
                enabled: true,
                permission: "allow",
                permissionChosen: false,
            },
            {
                name: "gmail_send",
                title: "Send email",
                description: "Send a new plain-text email.",
                write: true,
                enabled: true,
                permission: "ask",
                permissionChosen: false,
            },
        ],
    };

    beforeEach(() => {
        vi.clearAllMocks();
        vi.useFakeTimers();
        vi.mocked(listMcpConnectors).mockResolvedValue([]);
        vi.mocked(getGoogleWorkspaceStatus).mockImplementation(async (provider) =>
            provider === "gmail"
                ? gmailStatus
                : { ...gmailStatus, connected: false },
        );
    });

    afterEach(() => {
        cleanup();
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    async function openGmail() {
        render(<ConnectorsPage />);
        await act(flushMicrotasks);
        await act(async () => {
            fireEvent.click(
                within(screen.getByRole("region", { name: "Installed" })).getByRole(
                    "button",
                    { name: "Manage Gmail" },
                ),
            );
            await flushMicrotasks();
        });
        return within(screen.getByRole("dialog"));
    }

    it("sets Gmail's tool permissions from the shared Manage dialog", async () => {
        vi.useRealTimers();
        const user = userEvent.setup();
        const withSend = (permission: "allow" | "ask" | "never", permissionChosen: boolean) => ({
            ...gmailStatus,
            tools: gmailStatus.tools.map((tool) =>
                tool.name === "gmail_send"
                    ? { ...tool, permission, permissionChosen, enabled: permission !== "never" }
                    : tool,
            ),
        });
        vi.mocked(setGoogleWorkspaceToolPermission)
            .mockResolvedValueOnce(withSend("ask", true))
            .mockResolvedValueOnce(withSend("ask", false));
        const dialog = await openGmail();

        // The full account stays visible.
        expect(dialog.getByText("Account")).toBeTruthy();
        expect(dialog.getByText(gmailStatus.accountEmail!)).toBeTruthy();
        expect(dialog.getByText("Write")).toBeTruthy();
        expect(dialog.queryByRole("switch", { name: "Ask for permission for write actions" })).toBeNull();
        expect(dialog.getByText(/By default, Mike asks you before a tool changes data/)).toBeInTheDocument();
        expect(dialog.getByRole("button", { name: "Search email: Default: Always allow" })).toBeEnabled();

        // Ask by name is a choice of its own, then back to the default.
        await user.click(dialog.getByRole("button", { name: "Send email: Default: Ask" }));
        await user.click(screen.getByRole("menuitemradio", { name: "Ask" }));
        expect(setGoogleWorkspaceToolPermission).toHaveBeenLastCalledWith("gmail", "gmail_send", "ask", "personal");
        await user.click(await dialog.findByRole("button", { name: "Send email: Ask" }));
        await user.click(screen.getByRole("menuitemradio", { name: "Default: Ask" }));
        expect(setGoogleWorkspaceToolPermission).toHaveBeenLastCalledWith("gmail", "gmail_send", "default", "personal");
        expect(await dialog.findByRole("button", { name: "Send email: Default: Ask" })).toBeEnabled();
    });

    it("has no write-approval switch for an MCP connector and lets write tools be switched", async () => {
        const slack = makeSummary({
            id: "slack-1",
            name: "Slack",
            serverUrl: "https://mcp.slack.com/mcp",
            oauthConnected: true,
            toolCount: 1,
            tools: [
                {
                    id: "tool-post",
                    toolName: "post_message",
                    openaiToolName: "mcp_slack_post_message",
                    title: "Post message",
                    description: "Post a message.",
                    enabled: true,
                    readOnly: false,
                    destructive: false,
                    write: true,
                    lastSeenAt: "2026-01-01T00:00:00Z",
                },
            ],
        });
        vi.mocked(listMcpConnectors).mockResolvedValue([slack]);
        vi.mocked(getMcpConnector).mockResolvedValue(slack);
        vi.mocked(setMcpToolEnabled).mockResolvedValue({
            ...slack,
            tools: [{ ...slack.tools[0], enabled: false }],
        });
        render(<ConnectorsPage />);
        await act(flushMicrotasks);
        await act(async () => {
            fireEvent.click(screen.getByRole("button", { name: "Manage Slack" }));
            await flushMicrotasks();
        });
        const dialog = within(screen.getByRole("dialog"));
        expect(dialog.queryByRole("switch", { name: "Ask for permission for write actions" })).toBeNull();
        expect(dialog.queryByText("Ask for permission for write actions")).toBeNull();
        const tool = dialog.getByRole("switch", { name: "Post message enabled" });
        expect(tool).toBeEnabled();
        await act(async () => {
            fireEvent.click(tool);
            await flushMicrotasks();
        });
        expect(setMcpToolEnabled).toHaveBeenCalledWith(
            "slack-1",
            "tool-post",
            false,
        );
    });
});

describe("Connector read-only mode", () => {
    // Each tool as the server reports it: read-only makes a write "never"
    // without making it a choice; "Delete record" was turned off by hand.
    const toolsFor = (readOnly: boolean) => [
        { name: "search", title: "Search records", description: "Read records.", write: false, enabled: true, permission: "allow" as const, permissionChosen: false },
        readOnly
            ? { name: "create", title: "Create record", description: "Write a record.", write: true, enabled: false, permission: "never" as const, permissionChosen: false }
            : { name: "create", title: "Create record", description: "Write a record.", write: true, enabled: true, permission: "ask" as const, permissionChosen: false },
        { name: "delete", title: "Delete record", description: "Delete a record.", write: true, enabled: false, permission: "never" as const, permissionChosen: true },
    ];
    const tools = toolsFor(false);
    const status = {
        configured: true, available: true, schemaReady: true, connected: true, enabled: true,
        writeEnabled: true, readOnly: false,
        scope: null, redirectUri: null, pickerAvailable: false, tools,
    };
    beforeEach(() => {
        vi.clearAllMocks();
        vi.useFakeTimers();
        vi.mocked(listMcpConnectors).mockResolvedValue([]);
        vi.mocked(getGoogleDriveStatus).mockResolvedValue({ ...status, connected: false });
        vi.mocked(getGoogleWorkspaceStatus).mockResolvedValue({ ...status, connected: false });
    });
    afterEach(() => {
        cleanup();
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it.each([
        ["Google Drive", "google-drive"],
        ["Gmail", "gmail"],
        ["Google Calendar", "google-calendar"],
        ["Slack", "mcp"],
    ] as const)("disables %s writes and restores individual choices", async (name, provider) => {
        const updated = (readOnly: boolean) => ({ ...status, readOnly, tools: toolsFor(readOnly) });
        const mcpTools = (readOnly: boolean) => toolsFor(readOnly).map(tool => ({
            id: tool.name, toolName: tool.name, openaiToolName: tool.name,
            title: tool.title, description: tool.description, enabled: tool.enabled,
            readOnly: !tool.write, destructive: tool.write, write: tool.write,
            permission: tool.permission, permissionChosen: tool.permissionChosen,
            lastSeenAt: "2026-10-02T00:00:00Z",
        }));
        const mcp = makeSummary({ name: "Slack", serverUrl: "https://mcp.slack.com/mcp", readOnly: false, tools: mcpTools(false), toolCount: tools.length });
        if (provider === "mcp") {
            vi.mocked(listMcpConnectors).mockResolvedValue([mcp]);
            vi.mocked(getMcpConnector).mockResolvedValue(mcp);
            vi.mocked(updateMcpConnector).mockImplementation(async (_id, settings) => ({
                ...mcp, readOnly: settings.readOnly, tools: mcpTools(settings.readOnly === true),
            }));
        } else if (provider === "google-drive") {
            vi.mocked(getGoogleDriveStatus).mockResolvedValue(status);
            vi.mocked(updateGoogleDriveSettings).mockImplementation(async settings => updated(settings.readOnly === true));
        } else {
            vi.mocked(getGoogleWorkspaceStatus).mockImplementation(async requested => ({ ...status, connected: requested === provider }));
            vi.mocked(updateGoogleWorkspaceSettings).mockImplementation(async (_provider, settings) => updated(settings.readOnly === true));
        }
        render(<ConnectorsPage />);
        await act(flushMicrotasks);
        await act(async () => {
            fireEvent.click(within(screen.getByRole("region", { name: "Installed" })).getByRole("button", { name: `Manage ${name}` }));
            await flushMicrotasks();
        });
        const dialog = within(screen.getByRole("dialog"));
        const toggle = dialog.getByRole("switch", { name: "Read-only" });
        const control = (title: string) => dialog.getByRole("button", { name: new RegExp(`^${title}: `) });
        expect(dialog.queryByRole("switch", { name: "Ask for permission for write actions" })).not.toBeInTheDocument();
        expect(control("Create record")).toHaveAccessibleName("Create record: Default: Ask");
        expect(control("Create record")).toBeEnabled();
        expect(control("Delete record")).toHaveAccessibleName("Delete record: Never");
        await act(async () => { fireEvent.click(toggle); await flushMicrotasks(); });
        expect(toggle).toHaveAttribute("aria-checked", "true");
        // Writes show as Never and cannot be changed; reads keep their permission.
        expect(control("Create record")).toHaveAccessibleName("Create record: Never");
        expect(control("Create record")).toBeDisabled();
        expect(control("Delete record")).toBeDisabled();
        expect(control("Search records")).toHaveAccessibleName("Search records: Default: Always allow");
        expect(control("Search records")).toBeEnabled();
        if (provider === "mcp") expect(updateMcpConnector).toHaveBeenCalledWith(mcp.id, { readOnly: true });
        else if (provider === "google-drive") expect(updateGoogleDriveSettings).toHaveBeenCalledWith({ readOnly: true }, "personal");
        else expect(updateGoogleWorkspaceSettings).toHaveBeenCalledWith(provider, { readOnly: true }, "personal");
        await act(async () => { fireEvent.click(toggle); await flushMicrotasks(); });
        expect(toggle).toHaveAttribute("aria-checked", "false");
        expect(control("Create record")).toBeEnabled();
        expect(control("Create record")).toHaveAccessibleName("Create record: Default: Ask");
        expect(control("Delete record")).toHaveAccessibleName("Delete record: Never");
    });

    it("prevents overlapping tool and connector changes while the mode is saving", async () => {
        let finishSave!: (value: typeof status) => void;
        vi.mocked(getGoogleDriveStatus).mockResolvedValue(status);
        vi.mocked(updateGoogleDriveSettings).mockImplementation(() => new Promise(resolve => { finishSave = resolve; }));
        render(<ConnectorsPage />);
        await act(flushMicrotasks);
        await act(async () => {
            fireEvent.click(screen.getByRole("button", { name: "Manage Google Drive" }));
            await flushMicrotasks();
        });
        const dialog = within(screen.getByRole("dialog"));
        const toggle = dialog.getByRole("switch", { name: "Read-only" });
        await act(async () => { fireEvent.click(toggle); await flushMicrotasks(); });
        expect(toggle).toBeDisabled();
        expect(toggle).toHaveAttribute("aria-busy", "true");
        expect(dialog.getByRole("button", { name: "Create record: Default: Ask" })).toBeDisabled();
        expect(dialog.getByRole("button", { name: "Search records: Default: Always allow" })).toBeDisabled();
        expect(dialog.getByRole("button", { name: "Refresh" })).toBeDisabled();
        expect(dialog.getByRole("button", { name: "Delete" })).toBeDisabled();
        await act(async () => { finishSave({ ...status, readOnly: true, tools: toolsFor(true) }); await flushMicrotasks(); });
        expect(toggle).toBeEnabled();
        expect(toggle).toHaveAttribute("aria-checked", "true");
        expect(dialog.getByRole("button", { name: "Create record: Never" })).toBeDisabled();
    });

    it("shows a failed save and leaves write tools unchanged", async () => {
        vi.mocked(getGoogleDriveStatus).mockResolvedValue(status);
        vi.mocked(updateGoogleDriveSettings).mockRejectedValue(new Error("private backend detail"));
        render(<ConnectorsPage />);
        await act(flushMicrotasks);
        await act(async () => {
            fireEvent.click(screen.getByRole("button", { name: "Manage Google Drive" }));
            await flushMicrotasks();
        });
        const dialog = within(screen.getByRole("dialog"));
        const toggle = dialog.getByRole("switch", { name: "Read-only" });
        await act(async () => { fireEvent.click(toggle); await flushMicrotasks(); });
        expect(toggle).toHaveAttribute("aria-checked", "false");
        expect(dialog.getByRole("button", { name: "Create record: Default: Ask" })).toBeEnabled();
        expect(screen.getByText("Connector update failed")).toBeVisible();
        expect(screen.queryByText("private backend detail")).not.toBeInTheDocument();
    });

    it("shows a failed MCP save in the dialog", async () => {
        const mcp = makeSummary({ name: "Slack", serverUrl: "https://mcp.slack.com/mcp", readOnly: false });
        vi.mocked(listMcpConnectors).mockResolvedValue([mcp]);
        vi.mocked(getMcpConnector).mockResolvedValue(mcp);
        vi.mocked(updateMcpConnector).mockRejectedValue(new Error("private backend detail"));
        render(<ConnectorsPage />);
        await act(flushMicrotasks);
        await act(async () => {
            fireEvent.click(within(screen.getByRole("region", { name: "Installed" })).getByRole("button", { name: "Manage Slack" }));
            await flushMicrotasks();
        });
        const toggle = within(screen.getByRole("dialog")).getByRole("switch", { name: "Read-only" });
        await act(async () => { fireEvent.click(toggle); await flushMicrotasks(); });
        expect(toggle).toHaveAttribute("aria-checked", "false");
        expect(screen.getByText("Connector update failed")).toBeVisible();
        expect(screen.queryByText("private backend detail")).not.toBeInTheDocument();
    });
});

describe("Google services the operator switched off", () => {
    const status: GoogleWorkspaceStatus = {
        configured: true,
        available: true,
        schemaReady: true,
        connected: false,
        writeEnabled: false,
        enabled: true,
        redirectUri: null,
        tools: [],
    };
    const driveStatus = {
        ...status,
        available: true,
        scope: null,
        pickerAvailable: false,
    };

    beforeEach(() => {
        vi.clearAllMocks();
        vi.useFakeTimers();
        vi.mocked(listMcpConnectors).mockResolvedValue([]);
        vi.mocked(getGoogleDriveStatus).mockResolvedValue(driveStatus);
    });

    afterEach(() => {
        cleanup();
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    const discover = () => within(screen.getByRole("region", { name: "Discover" }));
    const installed = () => within(screen.getByRole("region", { name: "Installed" }));

    it("does not offer an unavailable service in Discover but still offers the others", async () => {
        vi.mocked(getGoogleWorkspaceStatus).mockImplementation(async (provider) => ({
            ...status,
            available: provider !== "gmail",
        }));
        render(<ConnectorsPage />);
        await act(flushMicrotasks);
        expect(discover().queryByRole("button", { name: "Add Gmail connector" })).toBeNull();
        expect(discover().getByRole("button", { name: "Add Google Calendar connector" })).toBeTruthy();
        expect(discover().getByRole("button", { name: "Add Google Drive connector" })).toBeTruthy();
        expect(installed().queryByRole("button", { name: "Manage Gmail" })).toBeNull();
    });

    it("keeps a connection made before the switch under Installed so it can be deleted", async () => {
        vi.mocked(getGoogleWorkspaceStatus).mockImplementation(async (provider) =>
            provider === "gmail"
                ? { ...status, available: false, connected: true, grantId: "g1", accountEmail: "old@example.com" }
                : status,
        );
        render(<ConnectorsPage />);
        await act(flushMicrotasks);
        expect(installed().getByRole("button", { name: "Manage Gmail" })).toBeTruthy();
        expect(discover().queryByRole("button", { name: "Add Gmail connector" })).toBeNull();
    });
});

describe("ConnectorsPage CourtListener", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(listMcpConnectors).mockResolvedValue([]);
        courtListener.installed = false;
        courtListener.loading = false;
        courtListener.status = null;
    });

    afterEach(() => {
        cleanup();
    });

    const discover = () => within(screen.getByRole("region", { name: "Discover" }));

    it.each([
        ["the deployment's bulk data", { tokenSource: null, bulkData: true }],
        ["the organization's token", { tokenSource: "org", bulkData: false }],
    ] as const)("switches CourtListener back on from Discover when %s needs no token", async (_case, status) => {
        courtListener.status = status;
        courtListener.setEnabled.mockResolvedValue(undefined);
        render(<ConnectorsPage />);
        await act(flushMicrotasks);
        await act(async () => {
            fireEvent.click(discover().getByRole("button", { name: "Add CourtListener connector" }));
        });
        expect(courtListener.setEnabled).toHaveBeenCalledWith(true);
        expect(screen.queryByRole("dialog", { name: "CourtListener token" })).toBeNull();
    });
    const installed = () => within(screen.getByRole("region", { name: "Installed" }));

    it("offers CourtListener in Discover until it is installed, with no extra text", async () => {
        render(<ConnectorsPage />);
        await act(flushMicrotasks);
        expect(screen.queryByRole("region", { name: "Built in" })).toBeNull();
        expect(installed().queryByRole("button", { name: "Manage CourtListener" })).toBeNull();
        fireEvent.click(discover().getByRole("button", { name: "Add CourtListener connector" }));
        expect(screen.getByRole("dialog", { name: "CourtListener token" })).toBeTruthy();
        // No explanatory line above the lists.
        expect(screen.queryByText(/workspace|Personal/)).toBeNull();
    });

    it("lists an installed CourtListener with its switch under Installed", async () => {
        courtListener.installed = true;
        render(<ConnectorsPage />);
        await act(flushMicrotasks);
        expect(discover().queryByRole("button", { name: "Add CourtListener connector" })).toBeNull();
        await act(async () => {
            fireEvent.click(installed().getByRole("switch", { name: "CourtListener connector" }));
            await flushMicrotasks();
        });
        expect(courtListener.setEnabled).toHaveBeenCalledWith(false);
        fireEvent.click(installed().getByRole("button", { name: "Manage CourtListener" }));
        expect(screen.getByRole("dialog", { name: "CourtListener token" })).toBeTruthy();
    });
});

describe("ConnectorsPage first load", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(listMcpConnectors).mockResolvedValue([]);
        vi.mocked(getGoogleWorkspaceStatus).mockResolvedValue({
            configured: true, available: true, schemaReady: true, connected: false,
            writeEnabled: false, enabled: true,
            readOnly: false, tools: [], redirectUri: null,
        });
        courtListener.installed = false;
        courtListener.loading = false;
    });

    afterEach(() => {
        cleanup();
    });

    const discover = () => within(screen.getByRole("region", { name: "Discover" }));

    it("shows no connector card until every source has answered", async () => {
        let resolveDrive!: (value: Awaited<ReturnType<typeof getGoogleDriveStatus>>) => void;
        vi.mocked(getGoogleDriveStatus).mockReturnValue(
            new Promise((resolve) => {
                resolveDrive = resolve;
            }),
        );
        render(<ConnectorsPage />);
        await act(flushMicrotasks);
        // Gmail, Calendar and the MCP list have answered; Drive has not.
        expect(discover().queryByRole("button", { name: /^Add / })).toBeNull();
        expect(screen.queryByText("No connectors yet.")).toBeNull();
        await act(async () => {
            resolveDrive({
                configured: true, available: false, schemaReady: true, connected: false,
                scope: null, enabled: true, writeEnabled: false,
                pickerAvailable: false, tools: [], redirectUri: null,
            });
            await flushMicrotasks();
        });
        // A switched-off Drive never appeared, so it cannot flash and vanish.
        expect(discover().queryByRole("button", { name: "Add Google Drive connector" })).toBeNull();
        expect(discover().getByRole("button", { name: "Add Gmail connector" })).toBeTruthy();
        expect(screen.getByText("No connectors yet.")).toBeTruthy();
    });

    it("waits for the profile before placing CourtListener", async () => {
        courtListener.loading = true;
        render(<ConnectorsPage />);
        await act(flushMicrotasks);
        expect(discover().queryByRole("button", { name: /^Add / })).toBeNull();
    });
});

describe("ConnectorsPage workspaces", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.useRealTimers();
        vi.mocked(listMcpConnectors).mockResolvedValue([]);
        vi.mocked(getGoogleWorkspaceStatus).mockResolvedValue({
            configured: true, available: true, schemaReady: true, connected: false,
            writeEnabled: false, enabled: true,
            readOnly: false, tools: [], redirectUri: null,
        });
        courtListener.installed = false;
        courtListener.loading = false;
    });

    afterEach(() => {
        cleanup();
    });

    const installed = () => within(screen.getByRole("region", { name: "Installed" }));

    // Settings lists Connectors under Workspace, which says the connectors
    // are the workspace's own; the page does not repeat it.
    it("says nothing about workspaces, with one workspace or several", async () => {
        const { unmount } = render(<ConnectorsPage />);
        await act(flushMicrotasks);
        expect(screen.queryByText(/workspace/i)).toBeNull();
        unmount();

        workspaceState.organizations = [{ id: "org-1", name: "Acme LLP" }];
        workspaceState.workspaceId = "org-1";
        workspaceState.activeOrganization = { id: "org-1", name: "Acme LLP" };
        render(<ConnectorsPage />);
        await act(flushMicrotasks);
        expect(screen.queryByText(/workspace/i)).toBeNull();
        expect(screen.queryByText(/Saved for/)).toBeNull();
    });

    it("reads and adds connectors in the active organization's workspace", async () => {
        workspaceState.workspaceId = "org-1";
        workspaceState.activeOrganization = { id: "org-1", name: "Acme LLP" };
        const notion = makeSummary({
            id: "notion-1",
            name: "Notion",
            serverUrl: "https://mcp.notion.com/mcp",
        });
        vi.mocked(createMcpConnector).mockResolvedValue({
            connector: notion,
            oauthRequired: false,
        });
        render(<ConnectorsPage />);
        await act(flushMicrotasks);

        expect(listMcpConnectors).toHaveBeenCalledWith("org-1");
        expect(getGoogleDriveStatus).toHaveBeenCalledWith("org-1");
        expect(getGoogleWorkspaceStatus).toHaveBeenCalledWith("gmail", "org-1");
        expect(getGoogleWorkspaceStatus).toHaveBeenCalledWith("google-calendar", "org-1");
        expect(courtListener.workspaces).toContain("org-1");
        expect(courtListener.workspaces).not.toContain("personal");

        vi.spyOn(window, "open").mockReturnValue({
            location: { href: "" },
            close: vi.fn(),
            closed: false,
        } as unknown as Window);
        vi.mocked(startMcpConnectorOAuth).mockResolvedValue({
            authorizationUrl: null,
            alreadyAuthorized: true,
            callbackOrigin: "https://api.example",
        });
        vi.mocked(refreshMcpConnectorTools).mockResolvedValue(notion);
        await act(async () => {
            fireEvent.click(screen.getByRole("button", { name: "Add Notion connector" }));
            await flushMicrotasks();
        });
        expect(createMcpConnector).toHaveBeenCalledWith(
            expect.objectContaining({ name: "Notion" }),
            "org-1",
        );
    });

    it("starts again from the other workspace's connectors on a switch", async () => {
        const slack = makeSummary({
            id: "slack-1",
            name: "Slack",
            serverUrl: "https://mcp.slack.com/mcp",
        });
        vi.mocked(listMcpConnectors).mockImplementation(async (workspace) =>
            workspace === "personal" ? [slack] : [],
        );
        const { rerender } = render(<ConnectorsPage />);
        await act(flushMicrotasks);
        expect(installed().getByRole("button", { name: "Manage Slack" })).toBeTruthy();

        workspaceState.workspaceId = "org-2";
        workspaceState.activeOrganization = { id: "org-2", name: "Beta LLP" };
        rerender(<ConnectorsPage />);
        await act(flushMicrotasks);

        expect(listMcpConnectors).toHaveBeenLastCalledWith("org-2");
        expect(getGoogleDriveStatus).toHaveBeenLastCalledWith("org-2");
        expect(courtListener.workspaces.at(-1)).toBe("org-2");
        expect(installed().queryByRole("button", { name: "Manage Slack" })).toBeNull();
        expect(screen.getByText("No connectors yet.")).toBeTruthy();
    });
});
