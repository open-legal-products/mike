"use client";

import { UserAvatar } from "@/app/components/ui/user-avatar";

import {
    useState,
    useEffect,
    useMemo,
    useCallback,
    useRef,
    type ReactNode,
    type UIEvent,
} from "react";
import {
  PanelLeft,
  PanelRight,
  ChevronsUpDown,
  ChevronDown,
  Loader2,
} from "lucide-react";
import { useAuth } from "@/app/contexts/AuthContext";
import { useUserProfile } from "@/app/contexts/UserProfileContext";
import { useChatHistoryContext } from "@/app/contexts/ChatHistoryContext";
import {
    PERSONAL_WORKSPACE,
    useWorkspace,
} from "@/app/contexts/WorkspaceContext";
import { workspaceMenuOptions, workspaceName } from "@mike/client";
import { useRouter, usePathname } from "next/navigation";
import Link from "next/link";
import { SidebarChatItem } from "@/app/components/shared/SidebarChatItem";
import {
    Dropdown,
    DropdownContent,
    DropdownItem,
    DropdownTrigger,
    WorkspaceMenuUI,
} from "@mike/ui";
import { SidebarHeading } from "@/app/components/shared/SidebarHeading";
import { SidebarLogo } from "@/app/components/shared/SidebarLogo";
import { WorkspaceMenuIcon } from "@/app/components/shared/WorkspaceMenuIcon";
import { SidebarProjectItem } from "@/app/components/shared/SidebarProjectItem";
import {
    ChatSkeuoIcon,
    IdeSkeuoIcon,
    FolderSkeuoIcon,
    LibrarySkeuoIcon,
    TabularReviewSkeuoIcon,
    TabularReviewCompleteIcon,
    WorkflowSkeuoIcon,
    PlaybookSkeuoIcon,
    OrganizationSkeuoIcon,
    SettingsSkeuoIcon,
    SignOutSkeuoIcon,
} from "@/app/components/shared/AppSidebarSkeuoIcons";
import { listProjectsPage } from "@/app/lib/mikeApi";
import { notifyError } from "@/app/lib/userFacingError";
import { subscribeProjectChanges } from "@/app/lib/projectChanges";
import { useAssistantPanel } from "@/app/contexts/AssistantPanelContext";
import { useAssignLatest } from "@/app/hooks/useLatestRef";
import type { Project } from "@/app/components/shared/types";
import { cn } from "@/app/lib/utils";
import { organizationAreaName } from "@/app/lib/organizationAreaName";
import { useAssistantHistoryStatuses } from "@/app/hooks/useAssistantHistoryStatuses";
import { useSidebarHistory } from "@/app/hooks/useSidebarHistory";
import { useTabularHistoryStatuses } from "@/app/hooks/useTabularHistoryStatuses";
import { usePlaybookRunHistoryStatuses } from "@/app/hooks/usePlaybookRunHistoryStatuses";
import { useViewedPlaybookRun } from "@/app/lib/playbookRunActivity";
import { SidebarPlaybookRunItem } from "@/app/components/shared/SidebarPlaybookRunItem";
import { notifyWorkspaceSwitched } from "@/app/hooks/useItemWorkspace";
import {
    LIQUID_GLASS_FLOAT_CLASS,
    LIQUID_GLASS_SELECTED_CLASS,
    LIQUID_GLASS_HOVER_CLASS,
} from "@/app/components/ui/liquid-surface";

/**
 * Where a workspace opens after a switch, and where the logo leads when there
 * is no workspace to switch to.
 */
const WORKSPACE_HOME = "/assistant";

const NAV_ITEMS = [
    { href: "/assistant", label: "Assistant", icon: ChatSkeuoIcon },
    { href: "/ide", label: "IDE", icon: IdeSkeuoIcon },
    { href: "/projects", label: "Projects", icon: FolderSkeuoIcon },
    { href: "/library", label: "Library", icon: LibrarySkeuoIcon },
    {
        href: "/tabular-reviews",
        label: "Tabular Review",
        icon: TabularReviewSkeuoIcon,
    },
    { href: "/workflows", label: "Workflows", icon: WorkflowSkeuoIcon },
    { href: "/playbooks", label: "Playbooks", icon: PlaybookSkeuoIcon },
];

const RECENT_PROJECT_PAGE_SIZE = 10;
// A cap, not a fixed height: a few projects take only the room they need,
// and many scroll, which is what pages in the rest.
const RECENT_PROJECT_LIST_HEIGHT_CLASS = "max-h-44";
// Room for an expanded project's recent chats and reviews.
const RECENT_PROJECT_LIST_EXPANDED_HEIGHT_CLASS = "max-h-64";
const recentProjectsCache = new Map<
    string,
    { projects: Project[]; hasMore: boolean }
>();

function isNearScrollEnd(element: HTMLDivElement) {
    return (
        element.scrollHeight - element.scrollTop - element.clientHeight <= 32
    );
}

interface AppSidebarProps {
    isOpen: boolean;
    onToggle: () => void;
}

/** Renders workspace navigation, recent content, and the current account menu with its photo or monogram. */
export function AppSidebar({ isOpen, onToggle }: AppSidebarProps) {
    const { user, signOut } = useAuth();
    const { profile } = useUserProfile();
    const {
        chats,
        setCurrentChatId,
        sideChatId,
        requestSideChat,
    } =
        useChatHistoryContext();
    const history = useSidebarHistory();
    const assistantPanel = useAssistantPanel();
    const router = useRouter();
    const pathname = usePathname();
    const activeReviewId = pathname.match(/\/tabular-reviews\/([^/]+)/)?.[1] ?? null;
    const reviewStatuses = useTabularHistoryStatuses(history.reviews, activeReviewId);
    // A run is on screen when its results are shown, wherever its page is.
    const viewedRunId = useViewedPlaybookRun();
    const runStatuses = usePlaybookRunHistoryStatuses(history.playbookRuns, viewedRunId);
    const routeChatId = useMemo(() => {
        if (pathname.startsWith("/assistant/chat/")) {
            return pathname.split("/").pop() ?? null;
        }

        const projectChatMatch = pathname.match(
            /^\/projects\/[^/]+\/assistant\/chat\/([^/]+)/,
        );
        return projectChatMatch?.[1] ?? null;
    }, [pathname]);
    const chatIds = useMemo(
        () => (chats ?? []).map((chat) => chat.id),
        [chats],
    );
    const onAssistantPage =
        pathname === "/assistant" || pathname.startsWith("/assistant/chat/");
    function openInSideChat(chatId: string) {
        // The assistant page, when it is the one on screen, opens the chat
        // beside its current one without a navigation; from anywhere else
        // the chat arrives in the URL it reads on mount.
        if (onAssistantPage) requestSideChat(chatId);
        else router.push(`/assistant?side=${encodeURIComponent(chatId)}`);
    }
    const {
        statuses: assistantHistoryStatuses,
        clearStatus: clearAssistantHistoryStatus,
    } = useAssistantHistoryStatuses({
        activeChatId: routeChatId,
        sideChatId,
        chatIds,
    });
    // Fade the contents in whenever the sidebar opens, from its own toggle or
    // from a page calling setSidebarOpen, but not when it is already open on
    // first render.
    const [shouldAnimate, setShouldAnimate] = useState(false);
    const [wasOpen, setWasOpen] = useState(isOpen);
    if (isOpen !== wasOpen) {
        setWasOpen(isOpen);
        if (isOpen) setShouldAnimate(true);
    }
    const [isDropdownOpen, setIsDropdownOpen] = useState(false);
    // The toggle slides out from under the pointer as the sidebar resizes, so
    // its hover background is held off after a click until the pointer next
    // enters or leaves it.
    const [toggleHoverSuppressed, setToggleHoverSuppressed] = useState(false);
    const [projectsCollapsed, setProjectsCollapsed] = useState(false);
    const [historyCollapsed, setHistoryCollapsed] = useState(false);
    const activeProjectId = pathname.match(/^\/projects\/([^/]+)/)?.[1] ?? null;
    const [expandedProjectIds, setExpandedProjectIds] = useState<
        ReadonlySet<string>
    >(() => new Set(activeProjectId ? [activeProjectId] : []));
    // Opening a project expands its recent items. It never collapses one the
    // user opened, so navigating away keeps their choice.
    const [lastActiveProjectId, setLastActiveProjectId] =
        useState(activeProjectId);
    if (activeProjectId !== lastActiveProjectId) {
        setLastActiveProjectId(activeProjectId);
        if (activeProjectId && !expandedProjectIds.has(activeProjectId)) {
            setExpandedProjectIds(
                (current) => new Set([...current, activeProjectId]),
            );
        }
    }
    const setProjectExpanded = useCallback(
        (projectId: string, expanded: boolean) => {
            setExpandedProjectIds((current) => {
                const next = new Set(current);
                if (expanded) next.add(projectId);
                else next.delete(projectId);
                return next;
            });
        },
        [],
    );
    const userId = user?.id ?? null;
    const {
        workspaceId,
        organizations,
        activeOrganization,
        setWorkspace,
    } = useWorkspace();
    const workspaceParam = workspaceId ?? undefined;
    // The switcher is navigation: what was on screen belonged to the
    // workspace just left, so the new one opens at its home.
    //
    // The page leaves first and the workspace follows. Changing it straight
    // away made the page being left reload itself for the new workspace — a
    // list flashing its loading state — only to be replaced a moment later.
    const pendingWorkspaceRef = useRef<{
        id: string;
        name: string;
        from: string;
    } | null>(null);
    const switchWorkspace = (next: string) => {
        if (next === workspaceId) return;
        const name = workspaceName(next, organizations);
        if (pathname === WORKSPACE_HOME) {
            pendingWorkspaceRef.current = null;
            setWorkspace(next);
            if (name) notifyWorkspaceSwitched(name);
            return;
        }
        pendingWorkspaceRef.current = { id: next, name, from: pathname };
        router.push(WORKSPACE_HOME);
    };
    useEffect(() => {
        const pending = pendingWorkspaceRef.current;
        // Any page other than the one being left: home, or wherever else
        // they went in the meantime.
        if (!pending || pathname === pending.from) return;
        pendingWorkspaceRef.current = null;
        setWorkspace(pending.id);
        if (pending.name) notifyWorkspaceSwitched(pending.name);
    }, [pathname, setWorkspace]);
    // Recent projects are remembered per account AND per workspace, so a
    // switch never paints the previous workspace's matters from cache.
    const projectsCacheKey = userId ? `${userId}:${workspaceId ?? ""}` : null;
    const projectsRequestRef = useRef(0);
    // The sidebar is headed by whose work it is showing: the organization's
    // name in its workspace, and plain "Mike" for personal work. `null` while
    // a remembered organization's name is still loading — saying "Mike" for
    // that moment would be naming the wrong workspace.
    const sidebarHeading = activeOrganization
        ? activeOrganization.name
        : workspaceId &&
            workspaceId !== PERSONAL_WORKSPACE &&
            organizations === null
          ? null
          : "Mike";
    // The logo is where the workspace is switched; with no organization to
    // switch to, it is only the way home.
    const canSwitchWorkspace =
        !!workspaceId && workspaceMenuOptions(organizations) !== null;
    const [recentProjects, setRecentProjects] = useState<Project[] | null>(
        null,
    );
    const [hasMoreRecentProjects, setHasMoreRecentProjects] = useState(false);
    const [loadingMoreRecentProjects, setLoadingMoreRecentProjects] =
        useState(false);
    const loadingMoreRecentProjectsRef = useRef(false);
    const [recentProjectsAttempt, setRecentProjectsAttempt] = useState(0);
    const displayedRecentProjects =
        recentProjects ??
        (projectsCacheKey
            ? recentProjectsCache.get(projectsCacheKey)?.projects
            : undefined) ??
        null;

    useEffect(() => {
        const request = ++projectsRequestRef.current;
        if (!userId) {
            setRecentProjects([]);
            setHasMoreRecentProjects(false);
            setLoadingMoreRecentProjects(false);
            loadingMoreRecentProjectsRef.current = false;
            return;
        }

        const cacheKey = projectsCacheKey;
        if (!cacheKey) return;
        const cached = recentProjectsCache.get(cacheKey);
        if (cached) {
            setRecentProjects(cached.projects);
            setHasMoreRecentProjects(cached.hasMore);
        } else {
            setRecentProjects(null);
            setHasMoreRecentProjects(false);
        }
        const controller = new AbortController();
        setLoadingMoreRecentProjects(false);
        loadingMoreRecentProjectsRef.current = false;

        listProjectsPage({
            limit: RECENT_PROJECT_PAGE_SIZE + 1,
            workspace: workspaceParam,
            scope: "mine",
            sortKey: "updated",
            sortDirection: "desc",
            signal: controller.signal,
        })
            .then((projects) => {
                if (controller.signal.aborted) return;
                const next = projects.slice(0, RECENT_PROJECT_PAGE_SIZE);
                const hasMore = projects.length > RECENT_PROJECT_PAGE_SIZE;
                recentProjectsCache.set(cacheKey, { projects: next, hasMore });
                setRecentProjects(next);
                setHasMoreRecentProjects(hasMore);
            })
            .catch((error) => {
                if (controller.signal.aborted) return;
                setRecentProjects([]);
                setHasMoreRecentProjects(false);
                // An empty Projects section reads as "you have no projects",
                // which is the one thing this failure does not mean.
                notifyError(error, {
                    action: "load your recent projects",
                    dedupeKey: "sidebar-recent-projects",
                    onRetry: () =>
                        setRecentProjectsAttempt((attempt) => attempt + 1),
                });
            });

        return () => {
            controller.abort();
            projectsRequestRef.current = request + 1;
        };
    }, [recentProjectsAttempt, userId, projectsCacheKey, workspaceParam]);

    // A project the assistant created, renamed or deleted: load the list
    // again. The rows on screen stay until the new ones arrive.
    useEffect(
        () =>
            subscribeProjectChanges(() =>
                setRecentProjectsAttempt((attempt) => attempt + 1),
            ),
        [],
    );

    const retryLoadMoreRecentProjectsRef = useRef<(() => void) | null>(null);
    const loadMoreRecentProjects = useCallback(async () => {
        if (
            !userId ||
            recentProjects === null ||
            !hasMoreRecentProjects ||
            loadingMoreRecentProjectsRef.current
        ) {
            return;
        }

        const cacheKey = projectsCacheKey;
        if (!cacheKey) return;
        loadingMoreRecentProjectsRef.current = true;
        setLoadingMoreRecentProjects(true);
        const request = projectsRequestRef.current;
        try {
            const projects = await listProjectsPage({
                limit: RECENT_PROJECT_PAGE_SIZE + 1,
                offset: recentProjects.length,
                workspace: workspaceParam,
                scope: "mine",
                sortKey: "updated",
                sortDirection: "desc",
            });
            // The workspace changed while this page was in flight: it
            // belongs to a list that is no longer on screen.
            if (request !== projectsRequestRef.current) return;
            const page = projects.slice(0, RECENT_PROJECT_PAGE_SIZE);
            setRecentProjects((current) => {
                const existing = new Set(
                    (current ?? []).map((project) => project.id),
                );
                const next = [
                    ...(current ?? []),
                    ...page.filter((project) => !existing.has(project.id)),
                ];
                recentProjectsCache.set(cacheKey, {
                    projects: next,
                    hasMore: projects.length > RECENT_PROJECT_PAGE_SIZE,
                });
                return next;
            });
            setHasMoreRecentProjects(
                projects.length > RECENT_PROJECT_PAGE_SIZE,
            );
        } catch (error) {
            // The current page survives; the user is told the next one did
            // not arrive instead of scrolling at a list that stopped growing.
            notifyError(error, {
                action: "load more projects",
                dedupeKey: "sidebar-recent-projects-more",
                onRetry: () => retryLoadMoreRecentProjectsRef.current?.(),
            });
        } finally {
            if (request === projectsRequestRef.current) {
                loadingMoreRecentProjectsRef.current = false;
                setLoadingMoreRecentProjects(false);
            }
        }
    }, [
        hasMoreRecentProjects,
        projectsCacheKey,
        recentProjects,
        userId,
        workspaceParam,
    ]);

    // "Retry" re-enters the latest paging callback; a callback cannot
    // reference itself.
    useAssignLatest(retryLoadMoreRecentProjectsRef, () => void loadMoreRecentProjects());

    const handleRecentProjectsScroll = useCallback(
        (event: UIEvent<HTMLDivElement>) => {
            if (isNearScrollEnd(event.currentTarget)) {
                void loadMoreRecentProjects();
            }
        },
        [loadMoreRecentProjects],
    );

    const handleHistoryScroll = (event: UIEvent<HTMLDivElement>) => {
        if (isNearScrollEnd(event.currentTarget)) void history.loadMore();
    };

    const handleToggle = () => {
        onToggle();
    };

    // A failed sign-out leaves the session live, which the user must know
    // about — on a shared machine especially. Signing out again is safe, so
    // the notice carries a real Retry.
    function handleSignOut() {
        void signOut()
            .then(() => router.push("/"))
            .catch((error) => {
                notifyError(error, {
                    action: "sign out",
                    dedupeKey: "sign-out",
                    onRetry: handleSignOut,
                });
            });
    }

    useEffect(() => {
        setCurrentChatId(routeChatId);
    }, [routeChatId, setCurrentChatId]);


    const getDisplayName = () => {
        if (!profile) return "";
        return profile.displayName || user?.email?.split("@")[0] || "";
    };

    const anyRecentProjectExpanded =
        displayedRecentProjects?.some((project) =>
            expandedProjectIds.has(project.id),
        ) ?? false;

    if (!user) return null;

    // The logo and the workspace's name, at the top of the open sidebar,
    // with anything that follows the name (the switcher's chevron).
    const renderSidebarMark = (trailing?: ReactNode) => (
        <>
            {/* Fades in with the section buttons: at the start of the opening
                the sidebar is still narrow, and the logo sat over the toggle.
                100ms in, the toggle has already moved well clear of it. */}
            <span
                data-slot="sidebar-logo"
                className={cn(
                    "flex shrink-0",
                    shouldAnimate && "sidebar-fade-in",
                )}
            >
                <SidebarLogo organization={activeOrganization} />
            </span>
            {sidebarHeading === null ? (
                <span
                    data-slot="sidebar-heading-loading"
                    role="status"
                    aria-label="Loading workspace"
                    className={cn("h-5 w-28 rounded bg-gray-200", shouldAnimate ? "sidebar-heading-enter" : "animate-pulse")}
                />
            ) : (
                <SidebarHeading
                    name={sidebarHeading}
                    className={
                        shouldAnimate ? "sidebar-heading-enter" : undefined
                    }
                    trailing={trailing}
                />
            )}
        </>
    );

    return (
        <>
            {/* Mobile: tapping outside the expanded sidebar closes it. The
                sidebar (z-[99]) sits above this scrim (z-[98]); md+ is
                unaffected since the sidebar is part of the layout there. */}
            {isOpen && (
                <div
                    className="fixed inset-0 z-[98] bg-gray-300/20 md:hidden"
                    onClick={handleToggle}
                    aria-hidden="true"
                />
            )}
            <div
                className={cn(
                    // Collapsed, it is as wide as one 28px control inside
                    // the 4px inset and the 1px border on each side.
                    isOpen
                        ? "w-60 h-[calc(var(--app-viewport-height)-1rem)] md:h-[calc(var(--app-viewport-height)-1.5rem)]"
                        : "max-md:hidden w-[38px] md:h-[calc(var(--app-viewport-height)-1.5rem)] h-auto pointer-events-none md:pointer-events-auto",
                    // Collapsed, the ends are full semicircles. The radii are
                    // lengths, not rounded-full, so the change animates with
                    // the width.
                    isOpen ? "rounded-2xl" : "rounded-[19px]",
                    // From md up, where the page sits beside it, every page
                    // is this 8px from it, whatever it is laid out on, so
                    // pages do not set a gap of their own on that side.
                    "my-2 ml-2 mr-0 md:my-3 md:ml-3 md:mr-2 overflow-visible",
                    LIQUID_GLASS_FLOAT_CLASS,
                    // The one inset for everything in the sidebar. The header
                    // and the account button are their 28px controls' height,
                    // so the header's middle sits 18px down: level with the
                    // page title beside it.
                    "absolute z-[99] flex shrink-0 flex-col p-1 transition-all duration-300 motion-reduce:transition-none md:relative",
                )}
            >
                {/* Toggle + Logo */}
                {/* Fixed at the controls' height: while the sidebar opens, the
                    name briefly drops to its two-line setting (35px), and a row
                    that grew with it jolted everything below. It overflows evenly
                    into the padding instead. */}
                <div
                    className={`h-7 shrink-0 items-center justify-between gap-1 ${
                        !isOpen ? "hidden md:flex" : "flex"
                    }`}
                >
                    {isOpen && (
                        <div className="min-w-0 flex-1">
                            {canSwitchWorkspace ? (
                                <Dropdown>
                                    <DropdownTrigger asChild>
                                        {/* Reaches the sidebar's inner edge, its
                                            own padding keeping the logo 6px in,
                                            so the menu opens from that edge. */}
                                        <button
                                            type="button"
                                            aria-label="Switch workspace"
                                            title={sidebarHeading ?? undefined}
                                            className="flex w-full min-w-0 items-center gap-1.5 px-1.5 text-left transition-opacity hover:opacity-80"
                                        >
                                            {renderSidebarMark(
                                                <ChevronDown
                                                    aria-hidden="true"
                                                    className="h-3.5 w-3.5 text-gray-400"
                                                />,
                                            )}
                                        </button>
                                    </DropdownTrigger>
                                    {/* As wide as the account menu: the sidebar's
                                        inner width, which is this button plus
                                        the 28px toggle and 4px gap beside it. */}
                                    <DropdownContent
                                        align="start"
                                        className="w-[calc(var(--radix-dropdown-menu-trigger-width)+32px)] whitespace-nowrap"
                                    >
                                        <WorkspaceMenuUI
                                            workspaceId={workspaceId}
                                            organizations={organizations}
                                            onSelect={switchWorkspace}
                                            renderIcon={(option) => (
                                                <WorkspaceMenuIcon
                                                    organization={
                                                        organizations?.find(
                                                            (org) =>
                                                                org.id ===
                                                                option.id,
                                                        ) ?? null
                                                    }
                                                />
                                            )}
                                        />
                                    </DropdownContent>
                                </Dropdown>
                            ) : (
                                <Link
                                    href={WORKSPACE_HOME}
                                    className="flex min-w-0 items-center gap-1.5 px-1.5 hover:opacity-80 transition-opacity"
                                >
                                    {renderSidebarMark()}
                                </Link>
                            )}
                        </div>
                    )}
                    <button
                        type="button"
                        onClick={() => {
                            setToggleHoverSuppressed(true);
                            handleToggle();
                        }}
                        onPointerEnter={() => setToggleHoverSuppressed(false)}
                        onPointerLeave={() => setToggleHoverSuppressed(false)}
                        aria-label={isOpen ? "Close sidebar" : "Open sidebar"}
                        className={cn(
                            "group flex h-7 w-7 shrink-0 items-center justify-center transition-[border-radius] duration-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500/40",
                            // Concentric with the sidebar's own corner: its
                            // radius (16px open, 19px collapsed) less the 1px
                            // border and the 4px inset.
                            isOpen ? "rounded-[11px]" : "rounded-[14px]",
                            !toggleHoverSuppressed && LIQUID_GLASS_HOVER_CLASS,
                        )}
                        title={isOpen ? "Close sidebar" : "Open sidebar"}
                    >
                        {isOpen ? (
                            <PanelLeft aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
                        ) : (
                            <span aria-hidden="true" className="relative flex h-4 w-4 items-center justify-center">
                                <span className="absolute inset-0 flex items-center justify-center group-hover:invisible group-focus-visible:invisible">
                                    <SidebarLogo
                                        organization={activeOrganization}
                                    />
                                </span>
                                <PanelLeft className="invisible h-3.5 w-3.5 shrink-0 group-hover:visible group-focus-visible:visible" />
                            </span>
                        )}
                    </button>
                </div>

                {/* Everything between the header and the account button
                    scrolls as one when the window is short, so the sidebar
                    never grows past the screen or slides under the footer. */}
                <div className="flex min-h-0 flex-1 flex-col overflow-y-auto overflow-x-hidden">
                    {/* Nav items */}
                    <div className="flex flex-col gap-1.5 pt-1.5">
                        {NAV_ITEMS.map(({ href, label, icon: Icon }) => {
                            const isActive =
                                href === "/assistant"
                                    ? pathname === href
                                    : href === "/projects"
                                      ? pathname === href
                                      : pathname === href ||
                                        pathname.startsWith(href + "/");
                            return (
                                <button
                                    key={href}
                                    onClick={() => router.push(href)}
                                    title={!isOpen ? label : ""}
                                    className={cn(
                                        "w-full h-7 flex items-center gap-2 px-1.5 rounded-md transition-colors text-left",
                                        isActive
                                            ? `${LIQUID_GLASS_SELECTED_CLASS} text-gray-900`
                                            : `text-gray-700 ${LIQUID_GLASS_HOVER_CLASS}`,
                                        !isOpen ? "hidden md:flex" : "flex",
                                    )}
                                >
                                    <Icon
                                        className={`h-4 w-4 flex-shrink-0 ${
                                            isActive
                                                ? "text-gray-900"
                                                : "text-black"
                                        }`}
                                    />
                                    {isOpen && (
                                        <span
                                            className={`text-sm font-medium ${
                                                shouldAnimate
                                                    ? "sidebar-fade-in-2"
                                                    : ""
                                            }`}
                                        >
                                            {label}
                                        </span>
                                    )}
                                </button>
                            );
                        })}
                    </div>

                    {isOpen && (
                        <div className="mt-4 flex min-h-0 flex-1 flex-col gap-4">
                            {/* Recent Projects */}
                            <div>
                                <button
                                    onClick={() => setProjectsCollapsed((v) => !v)}
                                    className={`mb-2 flex w-full items-center justify-between rounded-md px-1.5 text-xs font-semibold text-gray-500 transition-colors hover:text-gray-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500/40 ${
                                        shouldAnimate ? "sidebar-fade-in" : ""
                                    }`}
                                >
                                    <span>Recent Projects</span>
                                    <ChevronDown
                                        className={`h-3.5 w-3.5 transition-transform ${
                                            projectsCollapsed ? "-rotate-90" : ""
                                        }`}
                                    />
                                </button>
                                {!projectsCollapsed && (
                                    <div
                                        className={cn(
                                            anyRecentProjectExpanded
                                                ? RECENT_PROJECT_LIST_EXPANDED_HEIGHT_CLASS
                                                : RECENT_PROJECT_LIST_HEIGHT_CLASS,
                                            "overflow-y-auto transition-[max-height] duration-200 motion-reduce:transition-none",
                                        )}
                                        onScroll={handleRecentProjectsScroll}
                                    >
                                        {!displayedRecentProjects ? (
                                            <div className="space-y-1">
                                                {[50, 65, 45].map((w, i) => (
                                                    <div
                                                        key={i}
                                                        className="flex h-7 items-center gap-2 rounded-md px-1.5"
                                                    >
                                                        <div className="flex h-4 w-4 shrink-0 items-center justify-center">
                                                            <div className="h-3.5 w-3.5 rounded bg-gray-200 animate-pulse" />
                                                        </div>
                                                        <div
                                                            className="h-3 bg-gray-200 rounded animate-pulse"
                                                            style={{
                                                                width: `${w}%`,
                                                            }}
                                                        />
                                                    </div>
                                                ))}
                                            </div>
                                        ) : displayedRecentProjects.length === 0 ? (
                                            <div
                                                className={`px-1.5 py-2 text-xs text-gray-500 ${
                                                    shouldAnimate
                                                        ? "sidebar-fade-in-2"
                                                        : ""
                                                }`}
                                            >
                                                No projects yet
                                            </div>
                                        ) : (
                                            <div
                                                className={`space-y-1 pb-1 ${
                                                    shouldAnimate
                                                        ? "sidebar-fade-in-2"
                                                        : ""
                                                }`}
                                            >
                                                {displayedRecentProjects.map(
                                                    (project) => (
                                                        <SidebarProjectItem
                                                            key={project.id}
                                                            project={project}
                                                            pathname={pathname}
                                                            expanded={expandedProjectIds.has(
                                                                project.id,
                                                            )}
                                                            onExpandedChange={(
                                                                expanded,
                                                            ) =>
                                                                setProjectExpanded(
                                                                    project.id,
                                                                    expanded,
                                                                )
                                                            }
                                                            onOpenProject={() =>
                                                                router.push(
                                                                    `/projects/${project.id}`,
                                                                )
                                                            }
                                                        />
                                                    ),
                                                )}
                                                {loadingMoreRecentProjects && (
                                                    <div className="flex h-7 items-center justify-center">
                                                        <Loader2 className="h-3.5 w-3.5 animate-spin text-gray-400" />
                                                    </div>
                                                )}
                                            </div>
                                        )}
                                    </div>
                                )}
                            </div>

                            {/* History */}
                            <div
                                className={cn(
                                    "flex min-h-0 flex-col",
                                    !historyCollapsed && "flex-1",
                                )}
                            >
                                <button
                                    type="button"
                                    aria-expanded={!historyCollapsed}
                                    aria-controls="sidebar-history"
                                    onClick={() => setHistoryCollapsed((v) => !v)}
                                    className={`mb-2 flex w-full items-center justify-between rounded-md px-1.5 text-xs font-semibold text-gray-500 transition-colors hover:text-gray-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500/40 ${
                                        shouldAnimate ? "sidebar-fade-in" : ""
                                    }`}
                                >
                                    <span>History</span>
                                    <ChevronDown
                                        className={`h-3.5 w-3.5 transition-transform ${
                                            historyCollapsed ? "-rotate-90" : ""
                                        }`}
                                    />
                                </button>
                                <div
                                    id="sidebar-history"
                                    role="region"
                                    aria-label="History"
                                    className={cn(
                                        "min-h-0 flex-1 overflow-y-auto",
                                        historyCollapsed && "hidden",
                                    )}
                                    onScroll={handleHistoryScroll}
                                >
                                    {history.loading ? (
                                        <div className="space-y-1.5">
                                            {[40, 60, 50, 70, 45].map((w, i) => (
                                                <div
                                                    key={i}
                                                    className="flex h-7 items-center gap-2 rounded-md px-1.5"
                                                >
                                                    <div className="flex h-4 w-4 shrink-0 items-center justify-center">
                                                        <div className="h-3.5 w-3.5 rounded bg-gray-200 animate-pulse" />
                                                    </div>
                                                    <div
                                                        className="h-3 bg-gray-200 rounded animate-pulse"
                                                        style={{ width: `${w}%` }}
                                                    />
                                                </div>
                                            ))}
                                        </div>
                                    ) : history.items.length === 0 ? (
                                        <div
                                            className={`text-xs text-gray-500 py-2 px-1.5 ${
                                                shouldAnimate
                                                    ? "sidebar-fade-in-2"
                                                    : ""
                                            }`}
                                        >
                                            {!history.error && "No history yet"}
                                        </div>
                                    ) : (
                                        <>
                                            <div
                                                className={`space-y-1.5 ${
                                                    shouldAnimate
                                                        ? "sidebar-fade-in-2"
                                                        : ""
                                                }`}
                                            >
                                                {history.items.map((entry) => {
                                                    if (entry.kind === "review") {
                                                        const review = entry.item;
                                                        const title = review.title?.trim() || "Untitled review";
                                                        const projectName = review.project_name?.trim();
                                                        const fullTitle = projectName ? `${projectName}: ${title}` : title;
                                                        const href = review.project_id
                                                            ? `/projects/${review.project_id}/tabular-reviews/${review.id}`
                                                            : `/tabular-reviews/${review.id}`;
                                                        const active = pathname === href || pathname.startsWith(`${href}/`);
                                                        const status = reviewStatuses.statuses[review.id];
                                                        return (
                                                            <Link
                                                                key={`review:${review.id}`}
                                                                href={href}
                                                                title={fullTitle}
                                                                aria-label={`Tabular review: ${fullTitle}${status === "loading" ? " (Running)" : status === "complete" ? " (Complete)" : ""}`}
                                                                onClick={() => reviewStatuses.clearStatus(review.id)}
                                                                aria-current={active ? "page" : undefined}
                                                                className={cn(
                                                                    "flex h-7 w-full items-center gap-2 rounded-md px-1.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500/40",
                                                                    active
                                                                        ? `${LIQUID_GLASS_SELECTED_CLASS} text-gray-900`
                                                                        : `${LIQUID_GLASS_HOVER_CLASS} text-gray-700`,
                                                                )}
                                                            >
                                                                <span className="flex h-4 w-4 shrink-0 items-center justify-center">
                                                                    {status === "loading" ? (
                                                                        <Loader2 role="status" aria-label={`${title} review running`} className="h-3.5 w-3.5 animate-spin text-blue-600 motion-reduce:animate-none" />
                                                                    ) : status === "complete" ? (
                                                                        <TabularReviewCompleteIcon className="h-3.5 w-3.5" />
                                                                    ) : (
                                                                        <TabularReviewSkeuoIcon className="h-3.5 w-3.5" />
                                                                    )}
                                                                </span>
                                                                <span className="min-w-0 flex-1 truncate">
                                                                    {projectName && <span className="text-gray-400 font-normal">{projectName}: </span>}
                                                                    {title}
                                                                </span>
                                                            </Link>
                                                        );
                                                    }
                                                    if (entry.kind === "playbookRun") {
                                                        const run = entry.item;
                                                        return (
                                                            <SidebarPlaybookRunItem
                                                                key={`playbook-run:${run.id}`}
                                                                run={run}
                                                                isActive={viewedRunId === run.id}
                                                                status={runStatuses.statuses[run.id]}
                                                                onOpen={() => runStatuses.clearStatus(run.id)}
                                                            />
                                                        );
                                                    }
                                                    const chat = entry.item;
                                                    return (
                                                    <SidebarChatItem
                                                        key={`chat:${chat.id}`}
                                                        chat={chat}
                                                        isActive={
                                                            routeChatId === chat.id
                                                        }
                                                        projectName={
                                                            chat.project_name ??
                                                            undefined
                                                        }
                                                        responseStatus={
                                                            assistantHistoryStatuses[
                                                                chat.id
                                                            ]
                                                        }
                                                        onOpenInSideChat={
                                                            // Assistant chats only: a
                                                            // project's chats open in
                                                            // its own workspace. Not a
                                                            // chat already on screen.
                                                            chat.project_id ||
                                                            chat.id === routeChatId ||
                                                            chat.id === sideChatId
                                                                ? undefined
                                                                : () =>
                                                                      openInSideChat(
                                                                          chat.id,
                                                                      )
                                                        }
                                                        onSelect={() => {
                                                            clearAssistantHistoryStatus(
                                                                chat.id,
                                                            );
                                                            setCurrentChatId(
                                                                chat.id,
                                                            );
                                                            router.push(
                                                                chat.project_id
                                                                    ? `/projects/${chat.project_id}/assistant/chat/${chat.id}`
                                                                    : `/assistant/chat/${chat.id}`,
                                                            );
                                                        }}
                                                    />
                                                    );
                                                })}
                                            </div>
                                            {history.loadingMore && (
                                                <div className="flex h-7 items-center justify-center">
                                                    <Loader2 className="h-3.5 w-3.5 animate-spin text-gray-400" />
                                                </div>
                                            )}
                                        </>
                                    )}
                                    {!history.loading && history.error && (
                                        <button
                                            type="button"
                                            onClick={() => void history.retry()}
                                            className="mx-1.5 my-2 rounded text-left text-xs text-gray-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40"
                                        >
                                            Some history could not be loaded. Try again
                                        </button>
                                    )}
                                </div>
                            </div>
                        </div>
                    )}
                </div>

                {/* The assistant's side panel, then the account. */}
                <div className="flex shrink-0 flex-col gap-1.5 pt-1.5">
                    <button
                        type="button"
                        onClick={assistantPanel.toggle}
                        aria-pressed={assistantPanel.open}
                        aria-label="Ask Mike"
                        title={
                            !isOpen
                                ? "Ask Mike"
                                : assistantPanel.open
                                  ? "Close the assistant panel"
                                  : "Open the assistant panel"
                        }
                        className={cn(
                            "h-7 w-full items-center gap-2 rounded-md px-1.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40",
                            assistantPanel.open
                                ? `${LIQUID_GLASS_SELECTED_CLASS} text-gray-900`
                                : `text-gray-700 ${LIQUID_GLASS_HOVER_CLASS}`,
                            !isOpen ? "hidden md:flex" : "flex",
                        )}
                    >
                        <PanelRight
                            aria-hidden="true"
                            className="h-4 w-4 flex-shrink-0"
                        />
                        {isOpen && (
                            <span
                                className={`text-sm font-medium ${
                                    shouldAnimate ? "sidebar-fade-in-2" : ""
                                }`}
                            >
                                Ask Mike
                            </span>
                        )}
                    </button>
                    {user && (
                        <Dropdown
                            open={isDropdownOpen}
                            onOpenChange={setIsDropdownOpen}
                        >
                          <DropdownTrigger asChild>
                            <button
                                type="button"
                                aria-label="Account menu"
                                className={cn(
                                    "flex h-7 w-full shrink-0 items-center px-[3px] outline-none [transition:border-radius_300ms_cubic-bezier(0.4,0,0.2,1),background-color_150ms,color_150ms] focus-visible:ring-2 focus-visible:ring-blue-500/40 focus-visible:ring-offset-2",
                                    isOpen ? "rounded-xl" : "rounded-[14px]",
                                    !isOpen ? "hidden md:flex" : "",
                                    // Selected only while its menu is open,
                                    // not for as long as Settings is.
                                    isDropdownOpen
                                        ? LIQUID_GLASS_SELECTED_CLASS
                                        : LIQUID_GLASS_HOVER_CLASS,
                                )}
                                title={!isOpen ? user.email : undefined}
                            >
                                <UserAvatar photo={profile?.profilePhoto} name={profile?.displayName} email={user.email} className="h-5.5 w-5.5 text-[10px]" />
                                {isOpen && (
                                    <div
                                        className={`text-left flex-1 min-w-0 pl-2 flex items-center justify-between gap-2 ${
                                            shouldAnimate
                                                ? "sidebar-fade-in-2"
                                                : ""
                                        }`}
                                    >
                                        <span className="min-w-0 break-words text-sm font-medium text-gray-900 leading-tight">
                                            {getDisplayName()}
                                        </span>
                                        <ChevronsUpDown className="h-4 w-4 flex-shrink-0 text-gray-400" />
                                    </div>
                                )}
                            </button>
                          </DropdownTrigger>
                          <DropdownContent
                              side="top"
                              align="start"
                              className={cn(
                                  "whitespace-nowrap",
                                  isOpen
                                      ? "w-[var(--radix-dropdown-menu-trigger-width)]"
                                      : "w-56",
                              )}
                          >
                              <DropdownItem
                                  onSelect={() => router.push("/settings")}
                                  className="h-8 gap-2 rounded-md px-2 py-2 text-sm font-medium text-gray-700 hover:text-gray-700 focus:text-gray-700 data-[selected=true]:text-gray-900 data-[selected=true]:hover:text-gray-900 data-[selected=true]:focus:text-gray-900"
                              >
                                  <SettingsSkeuoIcon className="h-4 w-4 text-black" />
                                  Settings
                              </DropdownItem>
                              {/* The active organization's own settings.
                                  In the personal workspace there is none:
                                  the organizations a person belongs to are
                                  listed under Settings. */}
                              {activeOrganization ? (
                                  <DropdownItem
                                      onSelect={() =>
                                          router.push(
                                              `/organizations/${activeOrganization.id}/settings`,
                                          )
                                      }
                                      className="h-8 gap-2 rounded-md px-2 py-2 text-sm font-medium text-gray-700 hover:text-gray-700 focus:text-gray-700 data-[selected=true]:text-gray-900 data-[selected=true]:hover:text-gray-900 data-[selected=true]:focus:text-gray-900"
                                  >
                                      <OrganizationSkeuoIcon className="h-4 w-4 text-black" />
                                      {organizationAreaName(
                                          activeOrganization.role,
                                      )}
                                  </DropdownItem>
                              ) : null}
                              <DropdownItem
                                  onSelect={() => {
                                      void handleSignOut();
                                  }}
                                  className="h-8 gap-2 rounded-md px-2 py-2 text-sm font-medium text-gray-700 hover:text-gray-700 focus:text-gray-700 data-[selected=true]:text-gray-900 data-[selected=true]:hover:text-gray-900 data-[selected=true]:focus:text-gray-900"
                              >
                                  <SignOutSkeuoIcon className="h-4 w-4 text-black" />
                                  Sign out
                              </DropdownItem>
                          </DropdownContent>
                        </Dropdown>
                    )}
                </div>
            </div>
        </>
    );
}
