import { render, screen } from "@testing-library/react";
import ExcelJS from "exceljs";
import { expect, it, vi } from "vitest";
import type { Sheet } from "@fortune-sheet/core";
import { SpreadsheetView } from "./SpreadsheetView";

const fetchFile = vi.hoisted(() => vi.fn());

vi.mock("@/app/lib/authEvents", () => ({ authenticatedFetch: fetchFile }));
vi.mock("@/app/lib/mikeApi", () => ({
    getDocumentFileUrl: (id: string) => `/synthetic/${id}`,
}));
vi.mock("@fortune-sheet/react", () => ({ Workbook: () => null }));
vi.mock("./SpreadsheetWorkbook", () => ({
    SpreadsheetWorkbook: ({ sheets }: { sheets: Sheet[] }) => (
        <div>
            {sheets[0].celldata?.map(({ r, c, v }) => (
                <span key={`${r}_${c}`}>{`${v?.m ?? "none"} / ${v?.v}`}</span>
            ))}
        </div>
    ),
}));

it.each([
    { date1904: false, stored: "45717" },
    { date1904: true, stored: "44255" },
])(
    "shows the date and keeps the stored value (1904: $date1904)",
    async ({ date1904, stored }) => {
        const workbook = new ExcelJS.Workbook();
        workbook.properties.date1904 = date1904;
        const cell = workbook.addWorksheet("Contracts").getCell("A1");
        cell.value = new Date(Date.UTC(2025, 2, 1));
        cell.numFmt = "mmmm d, yyyy";
        fetchFile.mockResolvedValue(
            new Response(new Uint8Array(await workbook.xlsx.writeBuffer())),
        );

        render(<SpreadsheetView documentId={`contracts-${date1904}`} />);

        expect(
            await screen.findByText(`March 1, 2025 / ${stored}`),
        ).toBeVisible();
    },
);

it("shortens a long decimal but keeps the same digits stored as text", async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Totals");
    sheet.getCell("A1").value = 0.1 + 0.2;
    sheet.getCell("A2").value = "0.30000000000000004";
    fetchFile.mockResolvedValue(
        new Response(new Uint8Array(await workbook.xlsx.writeBuffer())),
    );

    render(<SpreadsheetView documentId="long-decimals" />);

    expect(await screen.findByText("0.3 / 0.30000000000000004")).toBeVisible();
    expect(screen.getByText("none / 0.30000000000000004")).toBeVisible();
});
