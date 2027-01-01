import { afterEach, describe, expect, it, vi } from "vitest";
import { hasDesktopFiles, trashDocumentFile, trashFolder, trashProjectFolder } from "./desktopFiles";

afterEach(() => {
    delete window.mikeDesktop;
});

// The web app has no folders of the person's to keep in step, even if a
// page of it is ever shown in a window that offers them.
describe("the web app and the person's folders", () => {
    it("moves nothing to the Trash and reports nothing to reach", async () => {
        const files = { trash: vi.fn(), trashFolder: vi.fn(), trashProjectFolder: vi.fn() };
        window.mikeDesktop = { platform: "darwin", files } as unknown as Window["mikeDesktop"];
        expect(hasDesktopFiles()).toBe(false);
        expect(await trashDocumentFile("doc-1")).toBe(true);
        expect(await trashFolder("library", "f-1")).toBe(true);
        expect(await trashProjectFolder("p-1")).toBe(true);
        for (const call of Object.values(files)) expect(call).not.toHaveBeenCalled();
    });
});
