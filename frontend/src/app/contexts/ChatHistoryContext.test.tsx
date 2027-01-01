import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastViewportUI, clearToasts } from "@mike/ui";

const { createChat, listChats } = vi.hoisted(() => ({
    createChat: vi.fn(),
    listChats: vi.fn(),
}));

const { reportError } = vi.hoisted(() => ({ reportError: vi.fn() }));
vi.mock("@/app/lib/errorReporting", async (original) => ({
    ...(await original<typeof import("@/app/lib/errorReporting")>()),
    reportError: (...args: unknown[]) => reportError(...args),
}));

vi.mock("@/app/lib/mikeApi", () => ({
    createChat: (...args: unknown[]) => createChat(...args),
    listChats: (...args: unknown[]) => listChats(...args),
    renameChat: vi.fn(async () => undefined),
    deleteChat: vi.fn(async () => undefined),
}));

// One stable user object: a fresh one per render would restart the loader.
const STABLE_USER = { id: "u1", email: "a@firm.test" };
vi.mock("@/app/contexts/AuthContext", () => ({
    useAuth: () => ({ user: STABLE_USER }),
}));
vi.mock("@/app/contexts/WorkspaceContext", () => ({
    useWorkspaceParam: () => undefined,
    useWorkspaceOrgId: () => null,
}));

import {
    ChatHistoryProvider,
    useChatHistoryContext,
} from "./ChatHistoryContext";

function Probe() {
    const { chats, hasMoreChats, loadMoreChats, saveChat } =
        useChatHistoryContext();
    return (
        <div>
            <button onClick={() => void loadMoreChats()}>more</button>
            <button onClick={() => void saveChat()}>save</button>
            <span data-testid="count">{chats?.length ?? "null"}</span>
            <span data-testid="has-more">{String(hasMoreChats)}</span>
        </div>
    );
}

function renderProvider() {
    return render(
        <>
            <ChatHistoryProvider>
                <Probe />
            </ChatHistoryProvider>
            <ToastViewportUI />
        </>,
    );
}

beforeEach(() => {
    vi.resetAllMocks();
    clearToasts();
    createChat.mockResolvedValue({ id: "chat-9" });
    listChats.mockResolvedValue([]);
});

afterEach(() => {
    clearToasts();
});

describe("ChatHistoryProvider failures", () => {
    // The old bare catch set an empty list, which is how "no chats yet"
    // looks: a failed history load was indistinguishable from a new account.
    it("tells the user when the chat list cannot be loaded", async () => {
        listChats.mockRejectedValue(new Error("boom"));

        renderProvider();

        await waitFor(() =>
            expect(screen.getByRole("alert")).toHaveTextContent(
                "Couldn't load your chats",
            ),
        );
    });

    it("retries the chat list from the toast", async () => {
        listChats.mockRejectedValueOnce(new Error("boom"));

        renderProvider();

        await waitFor(() => screen.getByRole("alert"));
        fireEvent.click(screen.getByRole("button", { name: "Retry" }));

        await waitFor(() => expect(listChats).toHaveBeenCalledTimes(2));
    });

    it("keeps the loaded page and reports a failed next page", async () => {
        listChats.mockResolvedValueOnce(
            Array.from({ length: 21 }, (_, index) => ({ id: `c${index}`, updated_at: "2026-09-23T00:00:00Z" })),
        );

        renderProvider();
        await waitFor(() =>
            expect(screen.getByTestId("has-more")).toHaveTextContent("true"),
        );

        listChats.mockRejectedValueOnce(new Error("boom"));
        fireEvent.click(screen.getByRole("button", { name: "more" }));

        await waitFor(() =>
            expect(screen.getByRole("alert")).toHaveTextContent(
                "Couldn't load more chats",
            ),
        );
        // The page already on screen is untouched.
        expect(screen.getByTestId("count")).toHaveTextContent("20");
    });

    it("tells the user when a new chat cannot be created", async () => {
        createChat.mockRejectedValue(new Error("boom"));

        renderProvider();
        await waitFor(() => expect(listChats).toHaveBeenCalled());

        fireEvent.click(screen.getByRole("button", { name: "save" }));

        await waitFor(() =>
            expect(screen.getByRole("alert")).toHaveTextContent(
                "Couldn't start a new chat",
            ),
        );
    });
});

describe("ChatHistoryProvider delete", () => {
    function SideProbe() {
        const { sideChatId, setSideChatId, deleteChat } = useChatHistoryContext();
        return (
            <div>
                <button onClick={() => setSideChatId("chat-1")}>side</button>
                <button onClick={() => void deleteChat("chat-1")}>delete</button>
                <span data-testid="side">{sideChatId ?? "none"}</span>
            </div>
        );
    }

    it("stops showing a deleted chat beside the current one", async () => {
        render(<ChatHistoryProvider><SideProbe /></ChatHistoryProvider>);
        await waitFor(() => expect(listChats).toHaveBeenCalled());

        fireEvent.click(screen.getByRole("button", { name: "side" }));
        expect(screen.getByTestId("side")).toHaveTextContent("chat-1");
        fireEvent.click(screen.getByRole("button", { name: "delete" }));

        await waitFor(() => expect(screen.getByTestId("side")).toHaveTextContent("none"));
    });
});

describe("ChatHistoryProvider and the app's other tabs", () => {
    const chat = (index: number) => ({
        id: `c${index}`,
        // Newest first, as the server lists them.
        updated_at: new Date(Date.UTC(2026, 8, 23) - index * 60_000).toISOString(),
    });
    // A second channel of the same name stands in for another tab.
    const announceFromAnotherTab = () => {
        const otherTab = new BroadcastChannel("mike:changes");
        otherTab.postMessage({ topic: "chat" });
        otherTab.close();
    };
    function ListProbe() {
        const { chats, deleteChat, loadMoreChats, renameChat } = useChatHistoryContext();
        return (
            <div>
                <button onClick={() => void renameChat("c3", "Renamed here").catch(() => {})}>rename c3</button>
                <span data-testid="c3-title">{chats?.find((c) => c.id === "c3")?.title ?? ""}</span>
                <button onClick={() => void loadMoreChats()}>more</button>
                <button onClick={() => void deleteChat("c3")}>delete c3</button>
                <button onClick={() => void deleteChat("c22")}>delete c22</button>
                <span data-testid="ids">{chats ? chats.map((c) => c.id).join(",") : "null"}</span>
            </div>
        );
    }
    const ids = () => screen.getByTestId("ids").textContent?.split(",") ?? [];

    it("reads again as many chats as were loaded, so older ones stay listed", async () => {
        const all = Array.from({ length: 40 }, (_, index) => chat(index));
        listChats.mockImplementation(async ({ limit, beforeId }) => {
            const from = beforeId ? all.findIndex((c) => c.id === beforeId) + 1 : 0;
            return all.slice(from, from + limit);
        });
        render(<ChatHistoryProvider><ListProbe /></ChatHistoryProvider>);
        await waitFor(() => expect(ids()).toHaveLength(20));
        fireEvent.click(screen.getByRole("button", { name: "more" }));
        await waitFor(() => expect(ids()).toHaveLength(30));

        listChats.mockClear();
        announceFromAnotherTab();

        await waitFor(() => expect(listChats).toHaveBeenCalledTimes(1));
        // One read for the thirty on screen (and one more row, to know
        // whether there are others), not the first twenty alone.
        expect(listChats.mock.calls[0][0]).toMatchObject({ limit: 31 });
        await waitFor(() => expect(listChats.mock.settledResults[0].type).toBe("fulfilled"));
        expect(ids()).toHaveLength(30);

        // "More" carries on from the last chat on screen.
        fireEvent.click(screen.getByRole("button", { name: "more" }));
        await waitFor(() => expect(ids()).toHaveLength(40));
        expect(listChats.mock.calls[1][0]).toMatchObject({ beforeId: "c29" });
    });

    it("reads a list longer than one read returns in pieces, and keeps all of it", async () => {
        const all = Array.from({ length: 130 }, (_, index) => chat(index));
        listChats.mockImplementation(async ({ limit, beforeId }) => {
            const from = beforeId ? all.findIndex((c) => c.id === beforeId) + 1 : 0;
            return all.slice(from, from + limit);
        });
        render(<ChatHistoryProvider><ListProbe /></ChatHistoryProvider>);
        await waitFor(() => expect(ids()).toHaveLength(20));
        for (let loaded = 30; loaded <= 120; loaded += 10) {
            fireEvent.click(screen.getByRole("button", { name: "more" }));
            await waitFor(() => expect(ids()).toHaveLength(loaded));
        }

        all[0] = { ...all[0], title: "Renamed elsewhere" } as (typeof all)[number];
        listChats.mockClear();
        announceFromAnotherTab();

        // The hundred and twenty on screen, in two reads: the second
        // carries on from the last chat of the first.
        await waitFor(() => expect(listChats).toHaveBeenCalledTimes(2));
        expect(listChats.mock.calls[0][0]).toMatchObject({ limit: 100 });
        expect(listChats.mock.calls[1][0]).toMatchObject({ limit: 22, beforeId: "c98" });
        await waitFor(() => expect(listChats.mock.settledResults[1].type).toBe("fulfilled"));
        expect(ids()).toHaveLength(120);

        // "More" carries on from the last chat on screen.
        fireEvent.click(screen.getByRole("button", { name: "more" }));
        await waitFor(() => expect(ids()).toHaveLength(130));
        expect(listChats.mock.calls[2][0]).toMatchObject({ beforeId: "c119" });
    });

    it("holds the next page while the list is being read again", async () => {
        const all = Array.from({ length: 40 }, (_, index) => chat(index));
        const serve = async ({ limit, beforeId }: { limit: number; beforeId?: string }) => {
            const from = beforeId ? all.findIndex((c) => c.id === beforeId) + 1 : 0;
            return all.slice(from, from + limit);
        };
        listChats.mockImplementation(serve);
        render(<ChatHistoryProvider><ListProbe /></ChatHistoryProvider>);
        await waitFor(() => expect(ids()).toHaveLength(20));

        // The refresh is held; "more" asked for meanwhile makes no request,
        // so the refresh cannot then drop a page it never knew of.
        let answer!: (rows: unknown[]) => void;
        listChats.mockClear();
        listChats.mockImplementationOnce(
            () => new Promise((resolve) => { answer = resolve; }),
        );
        announceFromAnotherTab();
        await waitFor(() => expect(listChats).toHaveBeenCalledTimes(1));
        fireEvent.click(screen.getByRole("button", { name: "more" }));
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(listChats).toHaveBeenCalledTimes(1);

        answer(all.slice(0, 21));
        await waitFor(() => expect(listChats.mock.settledResults[0].type).toBe("fulfilled"));
        await new Promise((resolve) => setTimeout(resolve, 20));
        fireEvent.click(screen.getByRole("button", { name: "more" }));
        await waitFor(() => expect(ids()).toHaveLength(30));
    });

    it("keeps a title given here over a read that began before it was saved", async () => {
        const all = Array.from({ length: 5 }, (_, index) => chat(index));
        listChats.mockResolvedValue(all);
        render(<ChatHistoryProvider><ListProbe /></ChatHistoryProvider>);
        await waitFor(() => expect(ids()).toHaveLength(5));
        const title = () => screen.getByTestId("c3-title").textContent;
        const before = title();

        // The read starts, the chat is renamed here and saved, and then the
        // read answers with the list as it was before.
        let answer!: (rows: unknown[]) => void;
        listChats.mockClear();
        listChats.mockImplementationOnce(
            () => new Promise((resolve) => { answer = resolve; }),
        );
        announceFromAnotherTab();
        await waitFor(() => expect(listChats).toHaveBeenCalledTimes(1));
        fireEvent.click(screen.getByRole("button", { name: "rename c3" }));
        await waitFor(() => expect(title()).toBe("Renamed here"));
        answer(all);
        await waitFor(() => expect(listChats.mock.settledResults[0].type).toBe("fulfilled"));
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(title()).toBe("Renamed here");
        expect(before).not.toBe("Renamed here");

        // A read that begins after the save has the server's word on it.
        listChats.mockResolvedValue(
            all.map((c) => (c.id === "c3" ? { ...c, title: "Renamed elsewhere since" } : c)),
        );
        announceFromAnotherTab();
        await waitFor(() => expect(title()).toBe("Renamed elsewhere since"));
    });

    it("does not bring back a chat deleted while its page was on its way", async () => {
        const all = Array.from({ length: 25 }, (_, index) => chat(index));
        listChats.mockResolvedValueOnce(all.slice(0, 21));
        render(<ChatHistoryProvider><ListProbe /></ChatHistoryProvider>);
        await waitFor(() => expect(ids()).toHaveLength(20));

        // "More" is asked for, a chat on that page is deleted (from the
        // chat itself, say), and then the page arrives with it.
        let answer!: (rows: unknown[]) => void;
        listChats.mockImplementationOnce(
            () => new Promise((resolve) => { answer = resolve; }),
        );
        fireEvent.click(screen.getByRole("button", { name: "more" }));
        await waitFor(() => expect(listChats).toHaveBeenCalledTimes(2));
        fireEvent.click(screen.getByRole("button", { name: "delete c22" }));
        await new Promise((resolve) => setTimeout(resolve, 20));
        answer(all.slice(20));

        await waitFor(() => expect(ids()).toHaveLength(24));
        expect(ids()).not.toContain("c22");
    });

    it("keeps the list on screen when that read fails, and says nothing", async () => {
        listChats.mockResolvedValueOnce(Array.from({ length: 5 }, (_, index) => chat(index)));
        render(
            <>
                <ChatHistoryProvider><ListProbe /></ChatHistoryProvider>
                <ToastViewportUI />
            </>,
        );
        await waitFor(() => expect(ids()).toHaveLength(5));

        listChats.mockClear();
        listChats.mockRejectedValueOnce(new Error("offline"));
        announceFromAnotherTab();

        await waitFor(() => expect(listChats).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(listChats.mock.settledResults[0].type).toBe("rejected"));
        expect(ids()).toHaveLength(5);
        expect(screen.queryByRole("alert")).toBeNull();
    });

    it("reports a fault from that read, which nothing on screen shows", async () => {
        listChats.mockResolvedValueOnce(Array.from({ length: 5 }, (_, index) => chat(index)));
        render(<ChatHistoryProvider><ListProbe /></ChatHistoryProvider>);
        await waitFor(() => expect(ids()).toHaveLength(5));

        // An answer that could not be read: nobody else has reported it.
        const unreadable = new SyntaxError("Unexpected token < in JSON");
        listChats.mockRejectedValueOnce(unreadable);
        announceFromAnotherTab();

        await waitFor(() =>
            expect(reportError).toHaveBeenCalledWith(
                unreadable,
                expect.objectContaining({
                    tags: expect.objectContaining({ operation: "chat.history" }),
                }),
            ),
        );
        expect(ids()).toHaveLength(5);
    });

    it("reads the list again when a change arrived before the first read did", async () => {
        // The first read was answered before the other tab's change, and
        // arrives after the announcement of it.
        let answerFirst!: (rows: unknown[]) => void;
        listChats.mockImplementationOnce(
            () => new Promise((resolve) => { answerFirst = resolve; }),
        );
        listChats.mockResolvedValueOnce([chat(0), chat(1), chat(2)]);
        render(<ChatHistoryProvider><ListProbe /></ChatHistoryProvider>);
        await waitFor(() => expect(listChats).toHaveBeenCalledTimes(1));
        // A listener of the test's own says when the announcement has
        // been delivered.
        const delivered = new Promise<void>((resolve) => {
            const listening = new BroadcastChannel("mike:changes");
            listening.onmessage = () => {
                listening.close();
                resolve();
            };
        });
        announceFromAnotherTab();
        await delivered;
        // Longer than the pause in which announcements are gathered.
        await new Promise((resolve) => setTimeout(resolve, 400));
        expect(listChats).toHaveBeenCalledTimes(1);

        answerFirst([chat(1), chat(2)]);

        await waitFor(() => expect(ids()).toEqual(["c0", "c1", "c2"]));
        expect(listChats).toHaveBeenCalledTimes(2);
    });

    it("does not bring back a chat deleted while the read was on its way", async () => {
        const all = Array.from({ length: 5 }, (_, index) => chat(index));
        listChats.mockResolvedValueOnce(all);
        render(<ChatHistoryProvider><ListProbe /></ChatHistoryProvider>);
        await waitFor(() => expect(ids()).toHaveLength(5));

        // The read starts, the chat is deleted here, and then the read
        // answers with the list as it was before the delete.
        let answer!: (rows: unknown[]) => void;
        listChats.mockImplementationOnce(
            () => new Promise((resolve) => { answer = resolve; }),
        );
        announceFromAnotherTab();
        await waitFor(() => expect(listChats).toHaveBeenCalledTimes(2));
        fireEvent.click(screen.getByRole("button", { name: "delete c3" }));
        await waitFor(() => expect(ids()).not.toContain("c3"));
        answer(all);

        await waitFor(() => expect(listChats.mock.settledResults[1].type).toBe("fulfilled"));
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(ids()).toEqual(["c0", "c1", "c2", "c4"]);
    });
});
