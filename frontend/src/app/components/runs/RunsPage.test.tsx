import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentRun } from "@/app/lib/mikeApi";
import type {
  AssistantEvent,
  ChatDetailOut,
} from "@/app/components/shared/types";

const navigation = vi.hoisted(() => ({
  search: "",
  push: vi.fn(),
  replace: vi.fn(),
  back: vi.fn(),
}));
vi.mock("next/navigation", () => ({
  usePathname: () => "/runs",
  useRouter: () => ({
    push: navigation.push,
    replace: navigation.replace,
    back: navigation.back,
  }),
  useSearchParams: () => new URLSearchParams(navigation.search),
}));

const screenSize = vi.hoisted(() => ({ desktop: true }));
vi.mock("@/app/hooks/useIsDesktop", () => ({
  useIsDesktop: () => screenSize.desktop,
}));

vi.mock("@/app/contexts/WorkspaceContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/app/contexts/WorkspaceContext")>()),
  useWorkspace: () => ({ workspaceId: null }),
}));
vi.mock("@/app/hooks/useWaitingRunCount", () => ({
  notifyRunsChanged: vi.fn(),
}));

vi.mock("@/app/lib/mikeApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/app/lib/mikeApi")>()),
  listAgentRuns: vi.fn(),
  cancelAgentRun: vi.fn(),
  getAgentRun: vi.fn(),
  getChat: vi.fn(),
}));

import { getAgentRun, getChat, listAgentRuns } from "@/app/lib/mikeApi";
import { refreshFirstPage, RunsPage } from "./RunsPage";

function makeRun(overrides: Partial<AgentRun>): AgentRun {
  return {
    id: "run-1",
    chat_id: "chat-1",
    chat_title: "Weekday briefing",
    project_id: null,
    source: "schedule",
    source_name: "Weekday briefing",
    prompt: "Say what a scheduled run is.",
    status: "completed",
    error_code: null,
    assistant_message_id: "answer-1",
    answer_excerpt: "A scheduled run is a task Mike does on its own.",
    expires_at: null,
    started_at: new Date(Date.now() - 6_000).toISOString(),
    finished_at: new Date().toISOString(),
    created_at: new Date().toISOString(),
    ...overrides,
  };
}

function chatWith(messages: ChatDetailOut["messages"]): ChatDetailOut {
  return { chat: { id: "chat-1" } as ChatDetailOut["chat"], messages };
}

const completed = makeRun({});
const waiting = makeRun({
  id: "run-2",
  chat_id: "chat-2",
  chat_title: "Weekly case digest",
  status: "waiting_for_user",
  assistant_message_id: "answer-2",
  answer_excerpt: null,
  finished_at: null,
});

const approvalAsk = {
  type: "ask_inputs",
  event_id: "e1",
  items: [
    {
      id: "i1",
      kind: "approval",
      connector_name: "Case Knowledge",
      tool_name: "get_connections",
      title: "Get connections",
      arguments: { caseId: "2026-0412" },
      binding: { type: "mcp", connector_id: "c1", tool_id: "t1" },
    },
  ],
} as AssistantEvent;

async function renderPage() {
  render(<RunsPage />);
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  navigation.search = "";
  screenSize.desktop = true;
  vi.mocked(listAgentRuns).mockResolvedValue({
    runs: [waiting, completed],
    next: null,
  });
  vi.mocked(getChat).mockImplementation(async (chatId: string) =>
    chatId === "chat-2"
      ? chatWith([
          { role: "user", content: "Summarise my cases." },
          {
            id: "answer-2",
            role: "assistant",
            content: "",
            events: [approvalAsk],
          },
        ])
      : chatWith([
          { role: "user", content: "Say what a scheduled run is." },
          {
            id: "answer-1",
            role: "assistant",
            content: "A scheduled run is a task Mike does on its own.",
            events: [
              {
                type: "mcp_tool_call",
                connector_id: "c1",
                connector_name: "Case Knowledge",
                tool_name: "list_cases",
                tool_title: "List cases",
                openai_tool_name: "mcp_list_cases",
                status: "ok",
              } as AssistantEvent,
            ],
          },
          { role: "user", content: "And then?" },
          {
            id: "answer-3",
            role: "assistant",
            content: "A later answer in the same chat.",
          },
        ]),
  );
});

afterEach(() => cleanup());

describe("RunsPage", () => {
  it("lists runs that need the person first, then by day, and previews the first", async () => {
    await renderPage();
    const groups = screen.getAllByRole("group");
    expect(groups.map((group) => group.getAttribute("aria-label"))).toEqual([
      "Needs you",
      "Today",
    ]);
    expect(
      within(groups[0]).getByRole("button", { name: "Weekly case digest" }),
    ).toBeTruthy();

    const preview = screen.getByRole("complementary", { name: "Run preview" });
    expect(
      within(preview).getByRole("heading", { name: "Weekly case digest" }),
    ).toBeTruthy();
    expect(
      within(preview).getByText(/Mike paused before running/).textContent,
    ).toBe("Mike paused before running Get connections on Case Knowledge.");
    expect(within(preview).getByText(/"caseId": "2026-0412"/)).toBeTruthy();
    const open = within(preview).getByRole("link", {
      name: "Open chat to decide",
    });
    expect(open.getAttribute("href")).toBe("/assistant/chat/chat-2");
  });

  it("shows the picked run's own answer and steps, and picks by replacing the URL", async () => {
    await renderPage();
    fireEvent.click(screen.getByRole("button", { name: "Weekday briefing" }));
    expect(navigation.replace).toHaveBeenCalledWith("/runs?run=run-1", {
      scroll: false,
    });

    navigation.search = "run=run-1";
    cleanup();
    await renderPage();
    const preview = screen.getByRole("complementary", { name: "Run preview" });
    expect(
      within(preview).getByText(
        "A scheduled run is a task Mike does on its own.",
      ),
    ).toBeTruthy();
    expect(
      within(preview).queryByText("A later answer in the same chat."),
    ).toBeNull();
    expect(
      within(preview).getByText("List cases · Case Knowledge"),
    ).toBeTruthy();
    expect(
      within(preview)
        .getByRole("link", { name: "Open chat" })
        .getAttribute("href"),
    ).toBe("/assistant/chat/chat-1");
    expect(
      screen
        .getByRole("button", { name: "Weekday briefing" })
        .getAttribute("aria-pressed"),
    ).toBe("true");
  });

  it("shows each run's answer in the list, or what it was asked until it has one", async () => {
    vi.mocked(listAgentRuns).mockResolvedValue({
      runs: [
        waiting,
        completed,
        makeRun({
          id: "run-3",
          chat_title: "Nightly sync",
          status: "failed",
          error_code: "turn_failed",
          answer_excerpt: null,
          prompt: "What was asked of the nightly sync.",
        }),
      ],
      next: null,
    });
    await renderPage();
    const today = screen.getByRole("group", { name: "Today" });
    expect(
      within(today).getByText(
        "A scheduled run is a task Mike does on its own.",
      ),
    ).toBeTruthy();
    expect(
      within(today).queryByText("Say what a scheduled run is."),
    ).toBeNull();
    // Without an answer yet, a run shows what it was asked.
    expect(
      within(today).getByText("What was asked of the nightly sync."),
    ).toBeTruthy();
    const needsYou = screen.getByRole("group", { name: "Needs you" });
    expect(
      within(needsYou).getByText("Say what a scheduled run is."),
    ).toBeTruthy();
  });

  it("puts what was asked above the answer, folded away until opened", async () => {
    navigation.search = "run=run-1";
    await renderPage();
    const preview = screen.getByRole("complementary", { name: "Run preview" });
    const asked = within(preview).getByRole("button", { name: /^Asked/ });
    expect(asked.getAttribute("aria-expanded")).toBe("false");
    const full = document.getElementById(
      asked.getAttribute("aria-controls") ?? "",
    );
    expect(full?.hidden).toBe(true);
    const answer = within(preview).getByText(
      "A scheduled run is a task Mike does on its own.",
    );
    expect(
      asked.compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    fireEvent.click(asked);
    expect(asked.getAttribute("aria-expanded")).toBe("true");
    expect(full?.hidden).toBe(false);
    expect(full?.textContent).toBe("Say what a scheduled run is.");
  });

  it("explains a failed run without reading its chat when the chat is gone", async () => {
    vi.mocked(listAgentRuns).mockResolvedValue({
      runs: [
        makeRun({
          id: "run-9",
          status: "failed",
          error_code: "chat_unavailable",
          chat_title: "Nightly sync",
        }),
      ],
      next: null,
    });
    await renderPage();
    const preview = screen.getByRole("complementary", { name: "Run preview" });
    expect(
      within(preview).getByText("Its chat is no longer available to you."),
    ).toBeTruthy();
    expect(
      within(preview).queryByRole("link", { name: /Open chat/ }),
    ).toBeNull();
    expect(getChat).not.toHaveBeenCalled();
  });

  it("opens a linked run that is older than the loaded pages", async () => {
    const old = makeRun({
      id: "run-old",
      chat_id: "chat-1",
      chat_title: "Last month's digest",
      created_at: "2026-11-20T08:00:00Z",
    });
    vi.mocked(getAgentRun).mockResolvedValue(old);
    navigation.search = "run=run-old";
    await renderPage();
    expect(getAgentRun).toHaveBeenCalledWith("run-old", undefined);
    const preview = screen.getByRole("complementary", { name: "Run preview" });
    expect(
      within(preview).getByRole("heading", { name: "Last month's digest" }),
    ).toBeTruthy();
  });

  it("falls back to the newest run when a linked run is gone", async () => {
    vi.mocked(getAgentRun).mockResolvedValue(null);
    navigation.search = "run=run-gone";
    await renderPage();
    const preview = screen.getByRole("complementary", { name: "Run preview" });
    expect(
      within(preview).getByRole("heading", { name: "Weekly case digest" }),
    ).toBeTruthy();
  });

  it("reads a linked run only when the loaded pages lack it", async () => {
    navigation.search = "run=run-1";
    await renderPage();
    expect(getAgentRun).not.toHaveBeenCalled();
  });

  it("loads older runs after the last page's cursor and appends them", async () => {
    const cursor = {
      before_created_at: "2026-12-24T08:00:00.123456+00:00",
      before_id: "run-1",
    };
    const older = makeRun({
      id: "run-old",
      chat_title: "Last week's digest",
      created_at: "2026-12-17T08:00:00Z",
    });
    vi.mocked(listAgentRuns)
      .mockResolvedValueOnce({ runs: [waiting, completed], next: cursor })
      .mockResolvedValueOnce({ runs: [completed, older], next: null });
    await renderPage();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    });
    expect(listAgentRuns).toHaveBeenLastCalledWith(undefined, cursor);
    expect(
      screen.getByRole("button", { name: "Last week's digest" }),
    ).toBeTruthy();
    // A run both pages carried is listed once; with no next page, nothing more loads.
    expect(
      screen.getAllByRole("button", { name: "Weekday briefing" }),
    ).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
  });

  it("keeps the runs a refreshed first page pushed out while older pages are loaded", () => {
    const previous = { runs: [waiting, completed], next: null };
    const fresh = makeRun({ id: "run-new", chat_title: "Fresh" });
    const nowDone = { ...waiting, status: "completed" as const };
    // Without older pages, the new first page is the whole truth.
    expect(
      refreshFirstPage(previous, { runs: [fresh], next: null }, false).runs.map(
        (run) => run.id,
      ),
    ).toEqual(["run-new"]);
    // With them, the completed run pushed out stays; the stale waiting copy does not.
    expect(
      refreshFirstPage(previous, { runs: [fresh], next: null }, true).runs.map(
        (run) => run.id,
      ),
    ).toEqual(["run-new", "run-1"]);
    expect(
      refreshFirstPage(previous, { runs: [nowDone], next: null }, true).runs,
    ).toEqual([nowDone, completed]);
    // A run that left "Needs you" and was read again stays, as it is now.
    const cancelled = { ...waiting, status: "canceled" as const };
    expect(
      refreshFirstPage(previous, { runs: [fresh], next: null }, true, new Map([[waiting.id, cancelled]])).runs,
    ).toEqual([fresh, cancelled, completed]);
    // A run that came to wait for the person after the page was read, as its re-read says, stays too.
    const running = { ...completed, status: "running" as const };
    const nowWaiting = { ...completed, status: "waiting_for_user" as const };
    expect(
      refreshFirstPage({ runs: [running], next: null }, { runs: [fresh], next: null }, true, new Map([[completed.id, nowWaiting]])).runs,
    ).toEqual([fresh, nowWaiting]);
  });

  it("re-reads an unfinished run on an older page when the list refreshes, as after cancelling it", async () => {
    const cursor = { before_created_at: "2026-12-24T08:00:00.123456+00:00", before_id: "run-1" };
    const olderRunning = makeRun({ id: "run-old", chat_title: "Last week's digest", status: "running", finished_at: null, created_at: "2026-12-17T08:00:00Z" });
    vi.mocked(listAgentRuns)
      .mockResolvedValueOnce({ runs: [completed], next: cursor })
      .mockResolvedValueOnce({ runs: [olderRunning], next: null })
      .mockResolvedValue({ runs: [completed], next: cursor });
    vi.mocked(getAgentRun).mockResolvedValue({ ...olderRunning, status: "canceled" });
    // The page's poll, run by hand.
    const polls: (() => void)[] = [];
    const realSetInterval = window.setInterval;
    const spy = vi.spyOn(window, "setInterval").mockImplementation(((handler: () => void, ms?: number) => {
      if (ms === 15_000) {
        polls.push(handler);
        return 0;
      }
      return realSetInterval(handler, ms);
    }) as typeof window.setInterval);
    try {
      await renderPage();
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Load more" }));
      });
      expect(screen.getAllByText("Running").length).toBeGreaterThan(0);
      // The running row keeps the page polling; the refresh reads it again.
      await act(async () => {
        polls.at(-1)?.();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(getAgentRun).toHaveBeenCalledWith("run-old", undefined);
      expect(screen.queryAllByText("Running")).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
  });

  describe("on a phone", () => {
    beforeEach(() => {
      screenSize.desktop = false;
    });

    it("shows only the list until a run is picked, which opens it as a page", async () => {
      await renderPage();
      expect(
        screen.queryByRole("complementary", { name: "Run preview" }),
      ).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Weekday briefing" }));
      expect(navigation.push).toHaveBeenCalledWith("/runs?run=run-1", {
        scroll: false,
      });
    });

    it("shows the picked run in place of the list, with a way back", async () => {
      navigation.search = "run=run-1";
      await renderPage();
      expect(screen.queryByRole("group", { name: "Today" })).toBeNull();
      const preview = screen.getByRole("complementary", {
        name: "Run preview",
      });
      expect(
        within(preview).getByText(
          "A scheduled run is a task Mike does on its own.",
        ),
      ).toBeTruthy();
      // Opened from outside the list: going back replaces the URL.
      fireEvent.click(screen.getByRole("button", { name: "Back to runs" }));
      expect(navigation.replace).toHaveBeenCalledWith("/runs", {
        scroll: false,
      });
      expect(navigation.back).not.toHaveBeenCalled();
    });
  });
});
