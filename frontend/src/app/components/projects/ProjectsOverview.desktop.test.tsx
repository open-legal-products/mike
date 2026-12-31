import { useState } from "react";
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectsOverview } from "./ProjectsOverview";

// The desktop app (frontend/desktopBuild.ts): no sharing and no
// organizations, with the sharing controls replaced as its build replaces
// them.
vi.mock("@/app/lib/target", () => ({ DESKTOP: true }));
vi.mock(
    "@/app/components/sharing",
    () => import("@/app/components/sharing/desktop"),
);

const { projectRows, usePaginatedProjectsSpy } = vi.hoisted(() => ({
    projectRows: { current: [] as Record<string, unknown>[] },
    usePaginatedProjectsSpy: vi.fn(),
}));

vi.mock("next/navigation", () => ({
    useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
    useSearchParams: () => ({ get: () => null }),
}));

vi.mock("@/app/hooks/useQueryParamTab", () => ({
    // A link from the web app could still say `?tab=shared`.
    useQueryParamTab: (tabs: string[], defaultTab: string) => [
        tabs.includes("shared") ? "shared" : defaultTab,
        vi.fn(),
    ],
}));

vi.mock("@/app/hooks/usePaginatedProjects", () => ({
    usePaginatedProjects: (options: unknown) => {
        usePaginatedProjectsSpy(options);
        const [selectedProjectIds, setSelectedProjectIds] = useState<string[]>([]);
        return {
            projects: projectRows.current,
            setProjects: vi.fn(),
            loading: false,
            loadingMore: false,
            hasMore: false,
            error: null,
            loadMoreError: null,
            loadMore: vi.fn(),
            retry: vi.fn(),
            selectedProjectIds,
            setSelectedProjectIds,
            selectAllMatching: vi.fn(),
            getProjectOwnerId: vi.fn(),
        };
    },
}));

vi.mock("@/app/contexts/AuthContext", () => ({
    useAuth: () => ({
        user: { id: "local-user", email: "you@mike.local" },
        isAuthenticated: true,
        authLoading: false,
    }),
}));

vi.mock("@/app/contexts/WorkspaceContext", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/app/contexts/WorkspaceContext")>()),
    useWorkspaceParam: () => "personal",
}));

vi.mock("@/app/lib/mikeApi", () => ({
    getProjectFilterOptions: vi.fn(() => new Promise(() => {})),
    setProjectMemoryEnabled: vi.fn(),
    updateProject: vi.fn(),
    deleteProject: vi.fn(),
}));

vi.mock("./NewProjectModal", () => ({ NewProjectModal: () => null }));
vi.mock("./ProjectDetailsModal", () => ({ ProjectDetailsModal: () => null }));

describe("ProjectsOverview in the desktop app", () => {
    beforeEach(() => {
        usePaginatedProjectsSpy.mockReset();
        projectRows.current = [
            {
                id: "matter",
                user_id: "local-user",
                name: "Lease matter",
                cm_number: "CM-1",
                practice: "Property",
                access_scope: "shared",
                direct_grant_count: 2,
                owner_display_name: "Ada Lovelace",
                owner_email: "you@mike.local",
                created_at: "2026-01-01T00:00:00Z",
                updated_at: "2026-01-01T00:00:00Z",
            },
        ];
        vi.stubGlobal(
            "matchMedia",
            vi.fn().mockReturnValue({
                matches: true,
                addEventListener: vi.fn(),
                removeEventListener: vi.fn(),
            }),
        );
    });

    it("lists every project, with no Shared with Me or My Projects to choose", () => {
        render(<ProjectsOverview />);

        expect(screen.getByText("Lease matter")).toBeInTheDocument();
        for (const tab of ["Shared with Me", "My Projects", "Private", "Public"]) {
            expect(screen.queryByRole("button", { name: tab })).toBeNull();
        }
        const calls = usePaginatedProjectsSpy.mock.calls;
        expect((calls[calls.length - 1][0] as { scope: string }).scope).toBe("all");
    });

    it("has no Access or Creator column", () => {
        const { container } = render(<ProjectsOverview />);

        expect(screen.getByText("CM")).toBeInTheDocument();
        expect(screen.getByText("CM-1")).toBeInTheDocument();
        expect(screen.queryByText("Access")).toBeNull();
        expect(screen.queryByText("Creator")).toBeNull();
        // Nor what those columns said of the row.
        expect(screen.queryByText("Private (Shared)")).toBeNull();
        expect(screen.queryByText("Ada Lovelace")).toBeNull();
        expect(container.innerHTML).not.toContain("mike.local");
    });
});
