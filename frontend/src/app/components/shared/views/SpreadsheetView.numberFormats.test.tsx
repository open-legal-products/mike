import { act, render, screen } from "@testing-library/react";
import ExcelJS from "exceljs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Sheet } from "@fortune-sheet/core";
import { SpreadsheetView } from "./SpreadsheetView";

const state = vi.hoisted(() => ({
    fetch: vi.fn(),
    readUses1904Dates: vi.fn(),
    formatterFails: false,
}));

vi.mock("@/app/lib/authEvents", () => ({ authenticatedFetch: state.fetch }));
vi.mock("@/app/lib/mikeApi", () => ({
    getDocumentFileUrl: (id: string) => `/synthetic/${id}`,
}));
vi.mock("@/app/lib/spreadsheetDateSystem", () => ({
    readUses1904Dates: state.readUses1904Dates,
}));
vi.mock("@/app/lib/spreadsheetNumberFormats", async (importOriginal) => {
    const original =
        await importOriginal<
            typeof import("@/app/lib/spreadsheetNumberFormats")
        >();
    return {
        ...original,
        applyNumberFormats: (
            ...args: Parameters<typeof original.applyNumberFormats>
        ) => {
            if (state.formatterFails) throw new Error("synthetic");
            original.applyNumberFormats(...args);
        },
    };
});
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

async function workbookResponse(day: number) {
    const workbook = new ExcelJS.Workbook();
    const cell = workbook.addWorksheet("Contracts").getCell("A1");
    cell.value = new Date(Date.UTC(2025, 2, day));
    cell.numFmt = "mmmm d, yyyy";
    return new Response(new Uint8Array(await workbook.xlsx.writeBuffer()));
}

beforeEach(() => {
    state.fetch.mockReset();
    state.readUses1904Dates.mockReset().mockResolvedValue(false);
    state.formatterFails = false;
});
afterEach(() => {
    vi.useRealTimers();
});

it("gives the grid the date text and the unchanged stored value", async () => {
    state.fetch.mockResolvedValue(await workbookResponse(1));
    render(<SpreadsheetView documentId="contracts" />);
    expect(await screen.findByText("March 1, 2025 / 45717")).toBeVisible();
});

it("ignores the old workbook when the source changes while it is being formatted", async () => {
    let finishOld!: (uses1904: boolean) => void;
    state.readUses1904Dates.mockReturnValueOnce(
        new Promise<boolean>((resolve) => {
            finishOld = resolve;
        }),
    );
    state.fetch
        .mockResolvedValueOnce(await workbookResponse(1))
        .mockResolvedValueOnce(await workbookResponse(2));
    const { rerender } = render(<SpreadsheetView documentId="old" />);
    await vi.waitFor(() =>
        expect(state.readUses1904Dates).toHaveBeenCalledTimes(1),
    );
    expect(screen.queryByText(/45717/)).toBeNull();

    rerender(<SpreadsheetView documentId="new" />);
    expect(await screen.findByText("March 2, 2025 / 45718")).toBeVisible();
    await act(async () => finishOld(false));

    expect(screen.queryByText(/45717/)).toBeNull();
    expect(screen.getByText("March 2, 2025 / 45718")).toBeVisible();
});

it("keeps the timeout message when formatting finishes too late", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let finish!: (uses1904: boolean) => void;
    state.readUses1904Dates.mockReturnValueOnce(
        new Promise<boolean>((resolve) => {
            finish = resolve;
        }),
    );
    state.fetch.mockResolvedValue(await workbookResponse(1));
    render(<SpreadsheetView documentId="slow" />);
    for (let i = 0; i < 500 && !state.readUses1904Dates.mock.calls.length; i++) {
        await act(async () => {
            await new Promise((resolve) => setImmediate(resolve));
            vi.advanceTimersByTime(1);
        });
    }
    expect(state.readUses1904Dates).toHaveBeenCalledTimes(1);
    await act(async () => {
        vi.advanceTimersByTime(30_000);
    });
    expect(screen.getByRole("alert")).toHaveTextContent(/could not be displayed/);

    await act(async () => finish(false));
    expect(screen.getByRole("alert")).toHaveTextContent(/could not be displayed/);
    expect(screen.queryByText(/45717/)).toBeNull();
});

it("reports an unexpected formatting error", async () => {
    state.formatterFails = true;
    state.fetch.mockResolvedValue(await workbookResponse(1));
    render(<SpreadsheetView documentId="broken" />);
    expect(await screen.findByRole("alert")).toHaveTextContent(
        /could not be displayed/,
    );
});
