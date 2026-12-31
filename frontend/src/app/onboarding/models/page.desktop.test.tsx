import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { API_KEY_PROVIDERS } from "@/app/lib/apiKeyState";

// The desktop app (frontend/desktopBuild.ts) has one person and no
// workspaces, so this step does not speak of one.
vi.mock("@/app/lib/target", () => ({ DESKTOP: true }));
vi.mock(
    "@/app/components/sharing",
    () => import("@/app/components/sharing/desktop"),
);

const mocks = vi.hoisted(() => ({
    push: vi.fn(),
    replace: vi.fn(),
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
        completeOnboarding: vi.fn(),
        updateApiKey: vi.fn(),
        updateApiKeyEnabled: vi.fn(),
    }),
}));
vi.mock("@/app/lib/mikeApi", async (original) => ({
    ...(await original<typeof import("@/app/lib/mikeApi")>()),
    listOrgs: vi.fn().mockResolvedValue([]),
    getOrgApiKeys: vi.fn().mockResolvedValue({ effective: {} }),
}));
vi.mock("@/app/components/popups/MfaVerificationPopup", () => ({
    MfaVerificationPopup: () => null,
    needsMfaVerification: vi.fn().mockResolvedValue(false),
}));
vi.mock("@/app/components/settings/RouterSettingsSection", () => ({
    RouterSettingsSection: () => null,
}));
vi.mock("@/app/components/site-logo", () => ({ SiteLogo: () => <div>Mike</div> }));

import OnboardingModelsPage from "./page";

function noKeys() {
    return Object.fromEntries(
        API_KEY_PROVIDERS.map((provider) => [provider, { configured: false, source: null }]),
    );
}

beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    mocks.apiKeys = noKeys();
});

describe("OnboardingModelsPage in the desktop app", () => {
    it("asks for a key without naming a workspace", async () => {
        render(<OnboardingModelsPage />);
        expect(
            await screen.findByText(
                "Add an API key for at least one provider to start using Mike.",
            ),
        ).toBeVisible();
        expect(screen.queryByText(/workspace/i)).toBeNull();
    });

    it("says models are available already without naming a workspace", async () => {
        mocks.apiKeys.openai = { configured: true, enabled: true, source: "env" };
        render(<OnboardingModelsPage />);
        expect(
            await screen.findByText("Models are already available, so you can finish now."),
        ).toBeVisible();
        expect(screen.queryByText(/workspace/i)).toBeNull();
    });
});
