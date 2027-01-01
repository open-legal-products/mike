import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

// The desktop app (frontend/desktopBuild.ts) adds documents to a folder on
// this computer; nothing is uploaded anywhere.
vi.mock("@/app/lib/target", () => ({ DESKTOP: true }));

import { DocumentUploadMenu } from "./DocumentUploadMenu";

describe("DocumentUploadMenu in the desktop app", () => {
    it("says Add for the button and each source", async () => {
        const user = userEvent.setup();
        const onUploadFiles = vi.fn();
        const onUploadFolder = vi.fn();
        render(
            <DocumentUploadMenu
                onSavedFiles={vi.fn()}
                onUploadFiles={onUploadFiles}
                onUploadFolder={onUploadFolder}
            />,
        );

        expect(screen.queryByRole("button", { name: "Upload" })).toBeNull();
        await user.click(screen.getByRole("button", { name: "Add" }));
        expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
            "Saved Documents",
            "Add Documents",
            "Add folder",
        ]);
        await user.click(screen.getByRole("menuitem", { name: "Add Documents" }));
        expect(onUploadFiles).toHaveBeenCalledOnce();

        await user.click(screen.getByRole("button", { name: "Add" }));
        await user.click(screen.getByRole("menuitem", { name: "Add folder" }));
        expect(onUploadFolder).toHaveBeenCalledOnce();
    });
});
