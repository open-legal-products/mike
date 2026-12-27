import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { getUserProfile } = vi.hoisted(() => ({ getUserProfile: vi.fn() }));

vi.mock("@/app/contexts/AuthContext", () => ({
    useAuth: () => ({ user: { id: "u1" }, isAuthenticated: true }),
}));
vi.mock("@/app/lib/mikeApi", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/app/lib/mikeApi")>()),
    getUserProfile: (...args: unknown[]) => getUserProfile(...args),
    getConfiguredModels: async () => [],
}));
vi.mock("@/app/hooks/useOllamaModels", () => ({ useOllamaModels: () => [] }));
vi.mock("@/app/hooks/useConfiguredModels", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/app/hooks/useConfiguredModels")>()),
    useConfiguredModels: () => [],
}));
vi.mock("@/app/components/popups/MfaVerificationPopup", () => ({
    MfaVerificationPopup: () => null,
    needsMfaVerification: vi.fn().mockResolvedValue(false),
}));

import { ModelToggle } from "@/app/components/assistant/ModelToggle";
import { PersonalProviderKeys } from "@/app/components/settings/PersonalProviderKeys";
import { UserProfileProvider } from "@/app/contexts/UserProfileContext";
import { useModelApiKeys } from "@/app/hooks/useModelApiKeys";
import { useModelRouterSelections } from "@/app/hooks/useModelRouterSelections";
import { API_KEY_PROVIDERS } from "@/app/lib/apiKeyState";

/**
 * A profile whose user saved an OpenAI key, an OpenRouter key and a Vercel
 * AI Gateway key, each with a model under it, as the backend answers it.
 */
function profileFrom(desktop: boolean) {
    return {
        displayName: "Ada",
        lastSelectedChatModel: null,
        lastSelectedReasoningLevel: "high",
        darkMode: false,
        openRouterModels: ["openai/gpt-5.5"],
        vercelModels: ["openai/gpt-5.4"],
        apiKeyStatus: desktop
            ? {
                  openai: true,
                  openrouter: true,
                  vercel: false,
                  sources: { openai: "user", openrouter: "user", vercel: null },
                  enabled: { openai: true, openrouter: true },
                  settings: {},
                  providers: API_KEY_PROVIDERS.filter((provider) => provider !== "vercel"),
              }
            : {
                  openai: true,
                  openrouter: true,
                  vercel: true,
                  sources: { openai: "user", openrouter: "user", vercel: "user" },
                  enabled: { openai: true, openrouter: true, vercel: true },
                  settings: {},
              },
    };
}

function Picker() {
    const apiKeys = useModelApiKeys();
    const routerSelections = useModelRouterSelections();
    return (
        <ModelToggle
            value="gpt-6-luna"
            onChange={() => {}}
            apiKeys={apiKeys}
            routerSelections={routerSelections}
        />
    );
}

const renderSettings = () =>
    render(
        <UserProfileProvider>
            <PersonalProviderKeys />
            <Picker />
        </UserProfileProvider>,
    );

const vercelCard = () =>
    screen.queryByRole("button", { name: /Vercel AI Gateway/ });

beforeEach(() => {
    window.localStorage.clear();
    getUserProfile.mockReset();
});

afterEach(() => {
    window.localStorage.clear();
});

describe("a backend that does not offer the Vercel AI Gateway (the desktop app)", () => {
    it("lists no Vercel AI Gateway card, saved or available", async () => {
        getUserProfile.mockResolvedValue(profileFrom(true));
        renderSettings();

        const saved = await screen.findByRole("button", { name: "Manage OpenRouter" });
        expect(within(screen.getByRole("region", { name: "Saved Providers" })).getAllByRole("button")).toEqual([
            screen.getByRole("button", { name: "Manage OpenAI" }),
            saved,
        ]);
        expect(
            within(screen.getByRole("region", { name: "Available Providers" })).getByRole("button", { name: "Add Amazon Bedrock" }),
        ).toBeVisible();
        expect(vercelCard()).not.toBeInTheDocument();
    });

    it("offers no model saved under a Vercel AI Gateway key", async () => {
        const user = userEvent.setup();
        getUserProfile.mockResolvedValue(profileFrom(true));
        renderSettings();
        await screen.findByRole("button", { name: "Manage OpenRouter" });

        await user.click(screen.getByRole("button", { name: "Choose model" }));

        expect(screen.getByRole("menuitem", { name: /GPT 5\.5/ })).toBeVisible();
        expect(screen.queryByRole("menuitem", { name: /GPT 5\.4/ })).not.toBeInTheDocument();
    });

    it("lays out no Vercel AI Gateway card while a later visit's profile loads", async () => {
        getUserProfile.mockResolvedValue(profileFrom(true));
        const first = renderSettings();
        await screen.findByRole("button", { name: "Manage OpenRouter" });
        first.unmount();

        getUserProfile.mockReturnValue(new Promise(() => {}));
        renderSettings();

        const available = screen.getByRole("region", { name: "Available Providers" });
        expect(within(available).getByRole("button", { name: "Add OpenAI" })).toBeInTheDocument();
        expect(vercelCard()).not.toBeInTheDocument();
    });
});

describe("a backend that offers every provider (the web app)", () => {
    it("lists the Vercel AI Gateway and offers its saved models", async () => {
        const user = userEvent.setup();
        getUserProfile.mockResolvedValue(profileFrom(false));
        renderSettings();

        await screen.findByRole("button", { name: "Manage OpenRouter" });
        expect(
            within(screen.getByRole("region", { name: "Saved Providers" })).getByRole("button", {
                name: "Manage Vercel AI Gateway",
            }),
        ).toBeVisible();
        await user.click(screen.getByRole("button", { name: "Choose model" }));
        expect(screen.getByRole("menuitem", { name: /GPT 5\.4/ })).toBeVisible();
    });

    it("lays out the Vercel AI Gateway card while the profile loads", () => {
        getUserProfile.mockReturnValue(new Promise(() => {}));
        renderSettings();

        expect(
            within(screen.getByRole("region", { name: "Available Providers" })).getByRole("button", { name: "Add Vercel AI Gateway" }),
        ).toBeInTheDocument();
    });
});
