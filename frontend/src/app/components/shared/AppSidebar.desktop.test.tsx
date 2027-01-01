import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { listProjectsPage, listTabularReviews } from "@/app/lib/mikeApi";
import type { Chat } from "@/app/components/shared/types";
import { AppSidebar } from "./AppSidebar";

// The desktop app (frontend/desktopBuild.ts): no sign-in, no sharing and no
// organizations, with the sharing controls replaced as its build replaces
// them.
vi.mock("@/app/lib/target", () => ({ DESKTOP: true }));
vi.mock(
  "@/app/components/sharing",
  () => import("@/app/components/sharing/desktop"),
);

const state = vi.hoisted(() => ({
  displayName: "Alice" as string | null,
  chats: [] as Chat[],
  inOrganization: false,
  signOut: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => "/assistant",
}));

vi.mock("next/image", () => ({
  default: ({ className }: { className?: string }) => (
    <span aria-hidden="true" className={className} />
  ),
}));

vi.mock("@/app/lib/mikeApi", () => ({
  listProjectsPage: vi.fn(async () => []),
  listProjectChats: vi.fn(async () => []),
  listTabularReviews: vi.fn(async () => []),
  getTabularReviewHistoryStatuses: vi.fn(async () => []),
}));

vi.mock("@/app/contexts/AuthContext", () => ({
  useAuth: () => ({
    // The account every desktop install has; not the person's own address.
    user: { id: "local-user", email: "you@mike.local" },
    signOut: state.signOut,
  }),
}));

vi.mock("@/app/contexts/UserProfileContext", () => ({
  useUserProfile: () => ({
    profile: { displayName: state.displayName, tier: "Free" },
  }),
}));

vi.mock("@/app/contexts/ChatHistoryContext", () => ({
  useChatHistoryContext: () => ({
    chats: state.chats,
    hasMoreChats: false,
    loadingMoreChats: false,
    loadMoreChats: vi.fn(),
    setCurrentChatId: vi.fn(),
    deleteChat: vi.fn(),
    renameChat: vi.fn(),
    leaveChat: vi.fn(),
  }),
}));

// Even told of organizations, the desktop sidebar offers none of them.
const ACME = { id: "org-acme", name: "Acme LLP", role: "owner" as const };
vi.mock("@/app/contexts/WorkspaceContext", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/app/contexts/WorkspaceContext")
  >()),
  useWorkspaceParam: () => "personal",
  useWorkspace: () => ({
    workspaceId: "personal",
    organizations: [ACME, { id: "org-beta", name: "Beta", role: "member" }],
    activeOrganization: state.inOrganization ? ACME : null,
    setWorkspace: vi.fn(),
    refreshOrganizations: vi.fn(),
  }),
}));

vi.mock("@mike/ui", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@mike/ui")>()),
  MikeIcon: () => <span aria-hidden="true" />,
}));

beforeEach(() => {
  vi.clearAllMocks();
  state.displayName = "Alice";
  state.chats = [];
  state.inOrganization = false;
  vi.mocked(listTabularReviews).mockResolvedValue([]);
  vi.mocked(listProjectsPage).mockResolvedValue([]);
});

describe("AppSidebar in the desktop app", () => {
  it("has no workspace switcher", () => {
    render(<AppSidebar isOpen onToggle={vi.fn()} />);

    expect(
      screen.queryByRole("button", { name: "Switch workspace" }),
    ).not.toBeInTheDocument();
    // The logo is only the way home.
    expect(screen.getByRole("link", { name: "Mike" })).toHaveAttribute(
      "href",
      "/assistant",
    );
  });

  it("offers Settings in the account menu, and neither signing out nor an organization", async () => {
    state.inOrganization = true;
    const user = userEvent.setup();
    render(<AppSidebar isOpen onToggle={vi.fn()} />);

    await user.click(screen.getByRole("button", { name: "Account menu" }));

    expect(screen.getByRole("menuitem", { name: "Settings" })).toBeVisible();
    expect(
      screen.queryByRole("menuitem", { name: /sign out|log out/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("menuitem", { name: /organi[sz]ation/i }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("menuitemradio")).not.toBeInTheDocument();
    expect(screen.queryByText("Workspace")).not.toBeInTheDocument();
  });

  it("shows the person's name and never the account's address", () => {
    const { container } = render(<AppSidebar isOpen onToggle={vi.fn()} />);

    const account = screen.getByRole("button", { name: "Account menu" });
    expect(account).toHaveTextContent("Alice");
    expect(container.innerHTML).not.toContain("mike.local");
  });

  it("does not put the account's address where a name is missing", () => {
    state.displayName = null;
    const { container } = render(<AppSidebar isOpen onToggle={vi.fn()} />);

    expect(
      screen.getByRole("button", { name: "Account menu" }),
    ).toBeInTheDocument();
    expect(container.innerHTML).not.toContain("mike.local");
    expect(screen.queryByText("you")).not.toBeInTheDocument();
  });

  it("marks no chat as shared", async () => {
    state.chats = [
      {
        id: "chat",
        title: "Lease review",
        user_id: "someone-else",
        project_id: null,
        is_owner: false,
        created_at: "2026-09-01T00:00:00Z",
        updated_at: "2026-10-14T00:00:00Z",
      } as Chat,
    ];
    render(<AppSidebar isOpen onToggle={vi.fn()} />);

    // Its name alone, without "(Shared)".
    expect(
      await screen.findByRole("button", { name: "Lease review" }),
    ).toBeInTheDocument();
    expect(screen.queryByText("Shared")).not.toBeInTheDocument();
  });

  it("offers renaming and deleting a chat, and no sharing of it", async () => {
    state.chats = [
      {
        id: "chat",
        title: "Lease review",
        user_id: "local-user",
        project_id: null,
        is_owner: true,
        created_at: "2026-09-01T00:00:00Z",
        updated_at: "2026-10-14T00:00:00Z",
      } as Chat,
    ];
    const user = userEvent.setup();
    render(<AppSidebar isOpen onToggle={vi.fn()} />);

    await user.click(
      await screen.findByRole("button", { name: "Actions for Lease review" }),
    );

    expect(screen.getByRole("menuitem", { name: "Rename" })).toBeVisible();
    expect(
      screen.queryByRole("menuitem", { name: "Share" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("menuitem", { name: "Leave" }),
    ).not.toBeInTheDocument();
  });
});
