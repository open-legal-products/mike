import { render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { listMyOrgInvitations } from "@/app/lib/mikeApi";
import { SettingsOverview } from "@/app/components/settings/SettingsOverview";
import SettingsLayout from "./layout";

// The desktop app (frontend/desktopBuild.ts): no sign-in and no
// organizations, so no Settings pages for them, with the sharing controls
// replaced as its build replaces them.
vi.mock("@/app/lib/target", () => ({ DESKTOP: true }));
vi.mock(
    "@/app/components/sharing",
    () => import("@/app/components/sharing/desktop"),
);

// The page header's breadcrumbs measure themselves against a media query.
vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
        matches: false,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
    })),
);

vi.mock("next/navigation", () => ({
    usePathname: () => "/settings",
    useRouter: () => ({ push: vi.fn() }),
}));

vi.mock("@/app/contexts/AuthContext", () => ({
    useAuth: () => ({
        isAuthenticated: true,
        authLoading: false,
        user: { id: "local-user", email: "you@mike.local" },
    }),
}));

vi.mock("@/app/lib/mikeApi", () => ({
    // A web build would have asked, and been told of one.
    listMyOrgInvitations: vi.fn(async () => [{ id: "invitation" }]),
}));

vi.mock("@/app/hooks/useMemberDataActions", () => ({
    useMemberDataActions: () => ({ canExport: true, canDelete: true }),
}));

vi.mock("@/app/hooks/useWorkspaceSettingsScope", () => ({
    useWorkspaceSettingsScope: () => ({ kind: "personal" }),
}));

const sectionNames = (group: string) =>
    within(screen.getByRole("region", { name: group }))
        .getAllByRole("link")
        .map((link) => {
            const label = link.getAttribute("aria-labelledby");
            return label ? document.getElementById(label)?.textContent : null;
        });

describe("SettingsLayout in the desktop app", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it("has no Security and no Organizations among the person's settings", () => {
        render(
            <SettingsLayout>
                <SettingsOverview />
            </SettingsLayout>,
        );

        expect(sectionNames("Personal")).toEqual([
            "Account",
            "Personalisation",
            "Appearance",
            "My Activity",
        ]);
        expect(sectionNames("Workspace")).toEqual([
            "Memory",
            "Connectors",
            "Features",
            "Model Preferences",
            "API Keys",
            "Usage",
            "Privacy & Data",
        ]);
        for (const href of ["/settings/security", "/settings/organizations"]) {
            expect(document.querySelector(`a[href="${href}"]`)).toBeNull();
        }
    });

    it("says nothing of an email on the Account card", () => {
        render(
            <SettingsLayout>
                <SettingsOverview />
            </SettingsLayout>,
        );

        expect(
            screen.getByRole("link", { name: "Account" }),
        ).toHaveAccessibleDescription("Your name, photo and plan.");
    });

    it("does not ask the server for invitations", async () => {
        render(
            <SettingsLayout>
                <SettingsOverview />
            </SettingsLayout>,
        );
        await Promise.resolve();

        expect(listMyOrgInvitations).not.toHaveBeenCalled();
    });
});
