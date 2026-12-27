import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { API_KEY_PROVIDERS } from "@/app/lib/apiKeyState";
import OnboardingModelsPage from "./page";
import { resetInvitationsStepForTests } from "@/app/onboarding/invitationsStep";

const mocks = vi.hoisted(() => ({
    push: vi.fn(),
    replace: vi.fn(),
    completeOnboarding: vi.fn(),
    updateApiKey: vi.fn(),
    updateApiKeyEnabled: vi.fn(),
    listOrgs: vi.fn(),
    getOrgApiKeys: vi.fn(),
    listMyOrgInvitations: vi.fn(),
    apiKeys: {} as Record<string, { configured: boolean; enabled?: boolean; source: string | null }>,
}));

vi.mock("next/navigation", () => ({ useRouter: () => mocks }));
vi.mock("@/app/contexts/AuthContext", () => ({
    useAuth: () => ({ user: { id: "user-1" }, authLoading: false }),
}));
vi.mock("@/app/contexts/UserProfileContext", () => ({
    useUserProfile: () => ({
        profile: { onboardingComplete: false, apiKeys: mocks.apiKeys, apiKeySettings: {} },
        loading: false,
        completeOnboarding: mocks.completeOnboarding,
        updateApiKey: mocks.updateApiKey,
        updateApiKeyEnabled: mocks.updateApiKeyEnabled,
    }),
}));
vi.mock("@/app/lib/mikeApi", async (original) => ({
    ...await original<typeof import("@/app/lib/mikeApi")>(),
    listOrgs: mocks.listOrgs,
    getOrgApiKeys: mocks.getOrgApiKeys,
    listMyOrgInvitations: mocks.listMyOrgInvitations,
}));
vi.mock("@/app/components/popups/MfaVerificationPopup", () => ({
    MfaVerificationPopup: () => null,
    needsMfaVerification: vi.fn().mockResolvedValue(false),
}));
vi.mock("@/app/components/settings/RouterSettingsSection", () => ({
    RouterSettingsSection: () => null,
}));
vi.mock("@/app/components/site-logo", () => ({ SiteLogo: () => <div>Mike</div> }));

function noKeys() {
    return Object.fromEntries(
        API_KEY_PROVIDERS.map((provider) => [provider, { configured: false, source: null }]),
    );
}

const DEFAULT_COPY = /Add an API key for at least one provider/;

describe("OnboardingModelsPage", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        window.localStorage.clear();
        mocks.apiKeys = noKeys();
        mocks.completeOnboarding.mockResolvedValue(true);
        mocks.updateApiKey.mockResolvedValue(true);
        mocks.listOrgs.mockResolvedValue([]);
        mocks.getOrgApiKeys.mockResolvedValue({ effective: {} });
        mocks.listMyOrgInvitations.mockResolvedValue([{ id: "invite-1" }]);
        resetInvitationsStepForTests();
    });

    it("offers every provider and finishes onboarding without a key", async () => {
        const user = userEvent.setup();
        render(<OnboardingModelsPage />);
        expect(await screen.findByText("Step 4 of 4")).toBeVisible();
        expect(screen.getByRole("heading", { name: "Connect a model" })).toBeVisible();
        expect(screen.getByText(DEFAULT_COPY)).toBeVisible();
        // Nothing is saved yet, so there is no Saved list to show.
        expect(screen.queryByRole("region", { name: "Saved providers" })).not.toBeInTheDocument();
        await user.click(screen.getByRole("button", { name: "Add a provider" }));
        expect(within(screen.getByRole("menu")).getAllByRole("menuitem")).toHaveLength(13);
        await user.keyboard("{Escape}");

        const finish = screen.getByRole("button", { name: "Finish" });
        expect(finish).toBeEnabled();
        await user.click(finish);
        expect(mocks.completeOnboarding).toHaveBeenCalledExactlyOnceWith();
        expect(mocks.replace).toHaveBeenCalledWith("/assistant");
        expect(mocks.listOrgs).not.toHaveBeenCalled();
    });

    it("saves a key through the same provider dialog as settings", async () => {
        const user = userEvent.setup();
        render(<OnboardingModelsPage />);
        await user.click(screen.getByRole("button", { name: "Add a provider" }));
        await user.click(screen.getByRole("menuitem", { name: "OpenAI" }));
        const dialog = await screen.findByRole("dialog", { name: "OpenAI" });
        await user.type(within(dialog).getByLabelText("OpenAI API Key"), "sk-test");
        await user.click(within(dialog).getByRole("button", { name: "Save" }));
        expect(mocks.updateApiKey).toHaveBeenCalledWith("openai", "sk-test", undefined);
        expect(mocks.completeOnboarding).not.toHaveBeenCalled();
    });

    it("reports a saved key, lists its provider under Saved and leaves it out of the menu", async () => {
        mocks.apiKeys.openai = { configured: true, enabled: true, source: "user" };
        const user = userEvent.setup();
        render(<OnboardingModelsPage />);
        expect(screen.getByText(/Your key is saved/)).toBeVisible();
        const saved = screen.getByRole("region", { name: "Saved providers" });
        expect(within(saved).getByRole("switch", { name: "OpenAI provider" })).toBeChecked();

        await user.click(screen.getByRole("button", { name: "Add a provider" }));
        const menu = screen.getByRole("menu");
        expect(within(menu).getAllByRole("menuitem")).toHaveLength(12);
        expect(within(menu).queryByRole("menuitem", { name: "OpenAI" })).not.toBeInTheDocument();
    });

    it("opens a saved provider's dialog from its row, with its switch", async () => {
        mocks.apiKeys.openai = { configured: true, enabled: true, source: "user" };
        const user = userEvent.setup();
        render(<OnboardingModelsPage />);
        await user.click(screen.getByRole("button", { name: "Manage OpenAI" }));
        const dialog = await screen.findByRole("dialog", { name: "OpenAI" });
        expect(within(dialog).getByRole("switch", { name: "Use OpenAI" })).toBeChecked();
        expect(within(dialog).getByRole("button", { name: "Clear" })).toBeEnabled();
    });

    it("switches a saved provider off from its row", async () => {
        mocks.apiKeys.openai = { configured: true, enabled: true, source: "user" };
        mocks.updateApiKeyEnabled.mockResolvedValue(true);
        const user = userEvent.setup();
        render(<OnboardingModelsPage />);
        await user.click(screen.getByRole("switch", { name: "OpenAI provider" }));
        expect(mocks.updateApiKeyEnabled).toHaveBeenCalledExactlyOnceWith("openai", false);
        // The switch is its own control: it does not open the dialog.
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });

    it("keeps the whole step in one card, with no card inside it", () => {
        mocks.apiKeys.openai = { configured: true, enabled: true, source: "user" };
        render(<OnboardingModelsPage />);
        const card = screen
            .getByRole("heading", { name: "Connect a model" })
            .closest<HTMLElement>(".liquid-glass-flat")!;
        // The Back button is glass too; no other surface sits in the card.
        expect(card.querySelectorAll(".liquid-glass-flat:not(button)")).toHaveLength(0);
        expect(card).toContainElement(screen.getByRole("region", { name: "Saved providers" }));
        expect(card).toContainElement(screen.getByRole("button", { name: "Add a provider" }));
        expect(card).toContainElement(screen.getByRole("button", { name: "Finish" }));
        // The narrow card every other step uses.
        expect(card.parentElement).toHaveClass("max-w-md");
    });

    it("says so in place of the menu once every provider has a key", () => {
        for (const provider of API_KEY_PROVIDERS) {
            mocks.apiKeys[provider] = { configured: true, enabled: true, source: "user" };
        }
        render(<OnboardingModelsPage />);
        expect(screen.getByText("Every provider has a key saved.")).toBeVisible();
        expect(screen.queryByRole("button", { name: "Add a provider" })).not.toBeInTheDocument();
        expect(screen.getAllByRole("switch")).toHaveLength(13);
    });

    it("says when the deployment already provides models", () => {
        mocks.apiKeys.claude = { configured: true, enabled: true, source: "env" };
        render(<OnboardingModelsPage />);
        expect(screen.getByText(/This deployment already provides models/)).toBeVisible();
        // An environment key is not the person's own: nothing is Saved yet.
        expect(screen.queryByRole("region", { name: "Saved providers" })).not.toBeInTheDocument();
    });

    it("names the organization just joined when it has models", async () => {
        window.localStorage.setItem("mike.activeWorkspace.user-1", "org-1");
        mocks.listOrgs.mockResolvedValue([{ id: "org-1", name: "Example LLP", role: "member" }]);
        mocks.getOrgApiKeys.mockResolvedValue({ effective: { claude: true, sources: { claude: "org" } } });
        render(<OnboardingModelsPage />);
        expect(await screen.findByText(/You joined Example LLP, and its models are available/)).toBeVisible();
        expect(mocks.getOrgApiKeys).toHaveBeenCalledWith("org-1");
        expect(screen.getByRole("button", { name: "Finish" })).toBeEnabled();
    });

    it("keeps the general wording when the joined organization has no models", async () => {
        window.localStorage.setItem("mike.activeWorkspace.user-1", "org-1");
        mocks.listOrgs.mockResolvedValue([{ id: "org-1", name: "Example LLP", role: "member" }]);
        mocks.getOrgApiKeys.mockResolvedValue({ effective: { claude: false } });
        render(<OnboardingModelsPage />);
        await vi.waitFor(() => expect(mocks.getOrgApiKeys).toHaveBeenCalledWith("org-1"));
        expect(screen.getByText(DEFAULT_COPY)).toBeVisible();
        expect(screen.queryByText(/You joined/)).not.toBeInTheDocument();
    });

    it("returns to invitations without completing onboarding", async () => {
        const user = userEvent.setup();
        render(<OnboardingModelsPage />);
        await user.click(screen.getByRole("button", { name: "Back" }));
        await waitFor(() =>
            expect(mocks.push).toHaveBeenCalledWith("/onboarding/invitations"),
        );
        expect(mocks.completeOnboarding).not.toHaveBeenCalled();
    });

    it("returns past the invitations step to practice when there were none, and counts three steps", async () => {
        mocks.listMyOrgInvitations.mockResolvedValue([]);
        const user = userEvent.setup();
        render(<OnboardingModelsPage />);
        expect(await screen.findByText("Step 3 of 3")).toBeVisible();
        await user.click(screen.getByRole("button", { name: "Back" }));
        await waitFor(() =>
            expect(mocks.push).toHaveBeenCalledWith("/onboarding/practice"),
        );
        expect(mocks.push).not.toHaveBeenCalledWith("/onboarding/invitations");
    });

    it("drops a Back still waiting on its answer once Finish starts", async () => {
        let answerLookup!: (invitations: { id: string }[]) => void;
        mocks.listMyOrgInvitations.mockReturnValue(
            new Promise((resolve) => {
                answerLookup = resolve;
            }),
        );
        let completed!: (saved: boolean) => void;
        mocks.completeOnboarding.mockReturnValue(
            new Promise<boolean>((resolve) => {
                completed = resolve;
            }),
        );
        const user = userEvent.setup();
        render(<OnboardingModelsPage />);

        // Back cannot say where it leads until the lookup answers; Finish is
        // pressed in the meantime.
        await user.click(screen.getByRole("button", { name: "Back" }));
        await user.click(screen.getByRole("button", { name: "Finish" }));
        expect(screen.getByRole("button", { name: "Finishing..." })).toBeDisabled();

        answerLookup([{ id: "invite-1" }]);
        expect(await screen.findByText("Step 4 of 4")).toBeVisible();
        expect(mocks.push).not.toHaveBeenCalled();

        completed(true);
        await waitFor(() => expect(mocks.replace).toHaveBeenCalledWith("/assistant"));
        expect(mocks.push).not.toHaveBeenCalled();
    });

    it("goes back as usual after a Finish that failed dropped the earlier Back", async () => {
        let answerLookup!: (invitations: { id: string }[]) => void;
        mocks.listMyOrgInvitations.mockReturnValue(
            new Promise((resolve) => {
                answerLookup = resolve;
            }),
        );
        mocks.completeOnboarding.mockResolvedValueOnce(false);
        const user = userEvent.setup();
        render(<OnboardingModelsPage />);

        await user.click(screen.getByRole("button", { name: "Back" }));
        await user.click(screen.getByRole("button", { name: "Finish" }));
        expect(await screen.findByRole("alert")).toHaveTextContent("Unable to finish setup");
        answerLookup([]);
        expect(await screen.findByText("Step 3 of 3")).toBeVisible();
        // The Back pressed before Finish stays dropped...
        expect(mocks.push).not.toHaveBeenCalled();

        // ...and one pressed now goes back.
        await user.click(screen.getByRole("button", { name: "Back" }));
        await waitFor(() =>
            expect(mocks.push).toHaveBeenCalledWith("/onboarding/practice"),
        );
        expect(mocks.push).toHaveBeenCalledTimes(1);
    });

    it("goes back once for a Back pressed twice while its answer is on its way", async () => {
        let answerLookup!: (invitations: { id: string }[]) => void;
        mocks.listMyOrgInvitations.mockReturnValue(
            new Promise((resolve) => {
                answerLookup = resolve;
            }),
        );
        const user = userEvent.setup();
        render(<OnboardingModelsPage />);

        await user.click(screen.getByRole("button", { name: "Back" }));
        await user.click(screen.getByRole("button", { name: "Back" }));
        answerLookup([{ id: "invite-1" }]);

        await waitFor(() =>
            expect(mocks.push).toHaveBeenCalledWith("/onboarding/invitations"),
        );
        expect(mocks.push).toHaveBeenCalledTimes(1);
    });

    it("allows retrying when completion fails", async () => {
        mocks.completeOnboarding.mockResolvedValueOnce(false);
        const user = userEvent.setup();
        render(<OnboardingModelsPage />);
        await user.click(screen.getByRole("button", { name: "Finish" }));
        expect(await screen.findByRole("alert")).toHaveTextContent("Unable to finish setup");
        expect(mocks.replace).not.toHaveBeenCalled();
        await user.click(screen.getByRole("button", { name: "Finish" }));
        expect(mocks.completeOnboarding).toHaveBeenCalledTimes(2);
        expect(mocks.replace).toHaveBeenCalledWith("/assistant");
    });
});
