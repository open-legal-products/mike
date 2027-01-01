import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ProjectPageHeader } from "./ProjectPageParts";

// The desktop app (frontend/desktopBuild.ts): a project is one person's, so
// its header has no Access.
vi.mock("@/app/lib/target", () => ({ DESKTOP: true }));

// The header's breadcrumbs measure themselves against a media query.
vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
        matches: false,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
    })),
);

vi.mock("@/app/components/shared/DocumentUploadMenu", () => ({
    DocumentUploadMenu: () => <button>Upload</button>,
}));

describe("ProjectPageHeader in the desktop app", () => {
    it("offers search, the project's actions and a new chat, and no Access", () => {
        const onOpenAccess = vi.fn();
        render(
            <ProjectPageHeader
                project={{ id: "project-1", name: "Matter" } as never}
                search=""
                activeSection="assistant"
                creatingReview={false}
                canManageProject
                roleKnown
                onBackToProjects={vi.fn()}
                onProjectRoot={vi.fn()}
                onOpenDetails={vi.fn()}
                onOpenMemory={vi.fn()}
                onDeleteProject={vi.fn()}
                onSearchChange={vi.fn()}
                onOpenAccess={onOpenAccess}
                onNewChat={vi.fn()}
                onNewReview={vi.fn()}
            />,
        );

        expect(screen.getAllByText("Matter").length).toBeGreaterThan(0);
        // Every button of the header, by its name: Access is not among them.
        expect(
            screen
                .getAllByRole("button")
                .map((button) => button.getAttribute("title"))
                .filter((title) => title && !title.startsWith("Back to")),
        ).toEqual(["Search…", "Actions", "Create chat"]);
        expect(screen.queryByTitle("Access")).toBeNull();
        expect(screen.queryByRole("button", { name: "Access" })).toBeNull();
        expect(screen.queryByRole("button", { name: /share|people/i })).toBeNull();
    });
});
