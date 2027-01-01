import { afterEach, describe, expect, it } from "vitest";
import { projectDeleteMessage, projectsDeleteMessage } from "./projectFolders";

afterEach(() => {
    delete window.mikeDesktop;
});

describe("what deleting a project does to its folder", () => {
    it("says the folder goes to the Trash on a Mac", () => {
        window.mikeDesktop = { platform: "darwin" } as unknown as Window["mikeDesktop"];
        expect(projectDeleteMessage()).toBe(
            "Its folder and the documents in it move to the Trash. Its chats and tabular reviews are deleted.",
        );
        expect(projectsDeleteMessage()).toBe(
            "Their folders and the documents in them move to the Trash. Their chats and tabular reviews are deleted.",
        );
    });

    it("says the Recycle Bin on Windows", () => {
        window.mikeDesktop = { platform: "win32" } as unknown as Window["mikeDesktop"];
        expect(projectDeleteMessage()).toContain("move to the Recycle Bin.");
        expect(projectsDeleteMessage()).toContain("move to the Recycle Bin.");
    });
});
