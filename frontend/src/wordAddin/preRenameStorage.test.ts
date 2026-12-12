import { describe, expect, it } from "vitest";

import type { Message } from "../../../word-addin/src/taskpane/types";
import { messageFromStorage } from "../../../word-addin/src/taskpane/lib/wordChatEvents";

// Device-only chats are not reached by the server's rename migration, so a
// row saved by a 2.x pane must read in today's shape.
describe("Word messages saved before the skills rename", () => {
    it("reads the selection from `workflow` on user and assistant rows", () => {
        const user = { role: "user", content: "Review", workflow: { id: "s1", title: "NDA review" } };
        expect(messageFromStorage(user as unknown as Message, "u")).toMatchObject({
            skill: { id: "s1", title: "NDA review" },
        });
        const assistant = { role: "assistant", content: "", events: [], workflow: { id: "s1", title: "NDA review" } };
        expect(messageFromStorage(assistant as unknown as Message, "a")).toMatchObject({
            skill: { id: "s1", title: "NDA review" },
        });
    });

    it("prefers `skill` and ignores a malformed legacy value", () => {
        const both = { role: "user", content: "", skill: { id: "new", title: "New" }, workflow: { id: "old", title: "Old" } };
        expect(messageFromStorage(both as unknown as Message, "u")).toMatchObject({ skill: { id: "new", title: "New" } });
        const malformed = { role: "user", content: "", workflow: "s1" };
        expect(messageFromStorage(malformed as unknown as Message, "u")).toMatchObject({ skill: undefined });
    });

    it("renames applied-workflow events, including a delegated agent's", () => {
        const saved = {
            role: "assistant",
            content: "Done.",
            events: [
                { type: "workflow_applied", workflow_id: "s1", title: "NDA review" },
                { type: "subagent", events: [{ type: "workflow_applied", workflow_id: "s2", title: "Clauses" }] },
                { type: "content", text: "Done." },
            ],
        };
        const message = messageFromStorage(saved as unknown as Message, "a");
        expect(message.role === "assistant" && message.events).toEqual([
            { type: "skill_applied", skill_id: "s1", title: "NDA review" },
            { type: "subagent", events: [{ type: "skill_applied", skill_id: "s2", title: "Clauses" }] },
            { type: "content", text: "Done." },
        ]);
    });
});
