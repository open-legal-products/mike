import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { Sheet } from "@fortune-sheet/core";
import { SpreadsheetView } from "./SpreadsheetView";

vi.mock("@/app/hooks/useFetchDocxBytes", () => {
    const bytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04]).buffer;
    return { useFetchDocxBytes: () => ({ bytes, loading: false, error: null }) };
});
vi.mock("luckyexcel", () => ({
    default: {
        transformExcelToLucky: (
            _file: File,
            done: (value: unknown) => void,
        ) =>
            done({
                sheets: [
                    {
                        name: "Contracts",
                        celldata: [
                            {
                                r: 0,
                                c: 0,
                                v: { ct: { fa: "0%", t: "n" }, v: "0.25" },
                            },
                        ],
                    },
                ],
            }),
    },
}));
vi.mock("@fortune-sheet/core", () => {
    throw new Error("synthetic chunk load failure");
});
vi.mock("@fortune-sheet/react", () => ({ Workbook: () => null }));
vi.mock("./SpreadsheetWorkbook", () => ({
    SpreadsheetWorkbook: ({ sheets }: { sheets: Sheet[] }) => (
        <div>{`Stored ${sheets[0].celldata?.[0].v?.v}`}</div>
    ),
}));

it("shows stored numbers when the formatter cannot be loaded", async () => {
    render(<SpreadsheetView documentId="contracts" />);
    expect(await screen.findByText("Stored 0.25")).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
});
