import { afterEach, describe, expect, it, vi } from "vitest";
import { announceChange, subscribeOtherTabChanges, topicsOfApiPath } from "./crossTab";

// A second channel of the same name stands in for another tab.
const otherTab = () => new BroadcastChannel("mike:changes");
const settled = () => new Promise((resolve) => setTimeout(resolve, 250));

describe("changes announced between tabs", () => {
    const channels: BroadcastChannel[] = [];
    afterEach(() => {
        for (const channel of channels.splice(0)) channel.close();
    });

    it("maps API paths to the kind of thing they change", () => {
        expect(topicsOfApiPath("/chat/abc")).toEqual(["chat"]);
        expect(topicsOfApiPath("/chat")).toEqual(["chat"]);
        expect(topicsOfApiPath("/projects/1/documents")).toEqual(["projects"]);
        expect(topicsOfApiPath("/tabular-review/9")).toEqual(["tabular-review"]);
        expect(topicsOfApiPath("/chatter")).toEqual([]);
        expect(topicsOfApiPath("/user/profile")).toEqual([]);
    });

    it("maps Settings' Delete all actions to what they delete", () => {
        expect(topicsOfApiPath("/user/chats")).toEqual(["chat"]);
        expect(topicsOfApiPath("/user/chats?workspace=personal")).toEqual(["chat"]);
        expect(topicsOfApiPath("/user/projects")).toEqual(["projects"]);
        expect(topicsOfApiPath("/user/tabular-reviews")).toEqual(["tabular-review"]);
        expect(topicsOfApiPath("/user/data")).toEqual([
            "chat",
            "projects",
            "tabular-review",
        ]);
        // The account itself is none of the lists.
        expect(topicsOfApiPath("/user/account")).toEqual([]);
    });

    it("runs a listener once for a burst of changes from another tab", async () => {
        const listener = vi.fn();
        const unsubscribe = subscribeOtherTabChanges("chat", listener);
        const other = otherTab();
        channels.push(other);
        other.postMessage({ topic: "chat" });
        other.postMessage({ topic: "chat" });
        other.postMessage({ topic: "projects" });
        await settled();
        expect(listener).toHaveBeenCalledTimes(1);
        unsubscribe();
        other.postMessage({ topic: "chat" });
        await settled();
        expect(listener).toHaveBeenCalledTimes(1);
    });

    it("tells other tabs and not this one", async () => {
        const here = vi.fn();
        const unsubscribe = subscribeOtherTabChanges("projects", here);
        const other = otherTab();
        channels.push(other);
        const heard = new Promise((resolve) => {
            other.onmessage = (event) => resolve(event.data);
        });
        announceChange("projects");
        expect(await heard).toEqual({ topic: "projects" });
        await settled();
        expect(here).not.toHaveBeenCalled();
        unsubscribe();
    });

    it("ignores anything that is not a known change", async () => {
        const listener = vi.fn();
        const unsubscribe = subscribeOtherTabChanges("chat", listener);
        const other = otherTab();
        channels.push(other);
        other.postMessage("chat");
        other.postMessage({ topic: 7 });
        other.postMessage(null);
        await settled();
        expect(listener).not.toHaveBeenCalled();
        unsubscribe();
    });

    it("does nothing where tabs cannot talk to each other", async () => {
        vi.resetModules();
        vi.stubGlobal("BroadcastChannel", undefined);
        try {
            const quiet = await import("./crossTab");
            const listener = vi.fn();
            const unsubscribe = quiet.subscribeOtherTabChanges("chat", listener);
            expect(() => quiet.announceChange("chat")).not.toThrow();
            unsubscribe();
            expect(listener).not.toHaveBeenCalled();
        } finally {
            vi.unstubAllGlobals();
            vi.resetModules();
        }
    });
});
