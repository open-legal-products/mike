import { render, screen, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/app/lib/target", () => ({ DESKTOP: true }));

import { PlaybookTable } from "./PlaybookTable";

type Compiling = NonNullable<ComponentProps<typeof PlaybookTable>["compiling"]>;

describe("the playbook table in the desktop app", () => {
    // Nobody to have made a playbook and nobody to share it with: the two
    // columns are not there, in a row still compiling as in any other.
    it("draws a compiling import under the same columns as the headings", () => {
        render(
            <PlaybookTable
                playbooks={[]}
                loading={false}
                error={null}
                filtered={false}
                emptyContext="all"
                disabled={false}
                selectedIds={new Set()}
                onSelect={vi.fn()}
                onRetry={vi.fn()}
                onImport={vi.fn()}
                onCreate={vi.fn()}
                onOpen={vi.fn()}
                onDetails={vi.fn()}
                onRun={vi.fn()}
                onPeople={vi.fn()}
                onDelete={vi.fn()}
                onDeleteSelected={vi.fn()}
                compiling={
                    [
                        {
                            id: "import-1",
                            name: "Supply terms",
                            filename: "supply-terms.docx",
                        },
                    ] as unknown as Compiling
                }
            />,
        );

        const headings = screen.getAllByRole("columnheader");
        expect(headings.map((heading) => heading.textContent)).not.toContain(
            "Creator",
        );
        const row = screen.getByText("Supply terms").closest('[role="row"]');
        expect(row).not.toBeNull();
        expect(within(row as HTMLElement).getAllByRole("cell")).toHaveLength(
            headings.length,
        );
    });
});
