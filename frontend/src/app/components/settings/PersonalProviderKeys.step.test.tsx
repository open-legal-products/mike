import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { API_KEY_PROVIDERS } from "@/app/lib/apiKeyState";
import { PersonalProviderKeys } from "./PersonalProviderKeys";

const mocks = vi.hoisted(() => ({
    loading: false,
    offeredProviders: undefined as readonly string[] | undefined,
    apiKeys: {} as Record<
        string,
        { configured: boolean; enabled?: boolean; source: string | null }
    >,
}));

vi.mock("@/app/contexts/UserProfileContext", () => ({
    useUserProfile: () => ({
        profile: mocks.loading
            ? null
            : { apiKeys: mocks.apiKeys, apiKeySettings: {} },
        loading: mocks.loading,
        offeredProviders: mocks.offeredProviders,
        updateApiKey: vi.fn(),
        updateApiKeyEnabled: vi.fn(),
    }),
}));
vi.mock("@/app/components/popups/MfaVerificationPopup", () => ({
    MfaVerificationPopup: () => null,
    needsMfaVerification: vi.fn().mockResolvedValue(false),
}));
vi.mock("@/app/components/settings/RouterSettingsSection", () => ({
    RouterSettingsSection: () => null,
}));

describe("PersonalProviderKeys as a step", () => {
    beforeEach(() => {
        mocks.loading = false;
        mocks.offeredProviders = undefined;
        mocks.apiKeys = Object.fromEntries(
            API_KEY_PROVIDERS.map((provider) => [
                provider,
                { configured: false, source: null },
            ]),
        );
    });

    it("holds the menu shut and lists nothing as saved while the profile loads", () => {
        mocks.loading = true;
        render(<PersonalProviderKeys variant="step" />);
        expect(screen.getByRole("button", { name: "Add a provider" })).toBeDisabled();
        expect(
            screen.queryByRole("region", { name: "Saved providers" }),
        ).not.toBeInTheDocument();
    });

    it("offers only the providers this deployment allows", async () => {
        mocks.offeredProviders = ["openai", "claude"];
        mocks.apiKeys.openai = { configured: true, enabled: true, source: "user" };
        const user = userEvent.setup();
        render(<PersonalProviderKeys variant="step" />);
        expect(
            within(
                screen.getByRole("region", { name: "Saved providers" }),
            ).getAllByRole("switch"),
        ).toHaveLength(1);
        await user.click(screen.getByRole("button", { name: "Add a provider" }));
        const items = within(screen.getByRole("menu")).getAllByRole("menuitem");
        expect(items.map((item) => item.textContent)).toEqual([
            "Anthropic (Claude)",
        ]);
    });

    it("keeps focus in the dialog a pick opens, and returns it to the menu's button when the dialog closes", async () => {
        const user = userEvent.setup();
        render(<PersonalProviderKeys variant="step" />);
        const add = screen.getByRole("button", { name: "Add a provider" });

        add.focus();
        await user.keyboard("{Enter}");
        await user.click(await screen.findByRole("menuitem", { name: "OpenAI" }));
        const dialog = await screen.findByRole("dialog");
        // Past the menu's own hand-back of focus, which comes on a timer
        // once the menu has gone.
        await new Promise((resolve) => setTimeout(resolve, 50));

        expect(screen.queryByRole("menu")).not.toBeInTheDocument();
        expect(dialog).toContainElement(document.activeElement as HTMLElement);

        await user.keyboard("{Escape}");

        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
        expect(add).toHaveFocus();
    });

    it("returns focus to the menu's button when the menu is closed without a pick", async () => {
        const user = userEvent.setup();
        render(<PersonalProviderKeys variant="step" />);
        const add = screen.getByRole("button", { name: "Add a provider" });

        await user.click(add);
        await screen.findByRole("menu");
        await user.keyboard("{Escape}");
        await new Promise((resolve) => setTimeout(resolve, 50));

        expect(screen.queryByRole("menu")).not.toBeInTheDocument();
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
        expect(add).toHaveFocus();
    });

    it("leaves the settings page on its two grids", () => {
        mocks.apiKeys.openai = { configured: true, enabled: true, source: "user" };
        render(<PersonalProviderKeys />);
        expect(
            within(
                screen.getByRole("region", { name: "Saved Providers" }),
            ).getByRole("switch", { name: "OpenAI provider" }),
        ).toBeChecked();
        expect(
            within(
                screen.getByRole("region", { name: "Available Providers" }),
            ).getAllByRole("button", { name: /^Add / }),
        ).toHaveLength(12);
        expect(
            screen.queryByRole("button", { name: "Add a provider" }),
        ).not.toBeInTheDocument();
    });
});
