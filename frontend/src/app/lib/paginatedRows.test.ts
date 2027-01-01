import { describe, expect, it } from "vitest";
import {
    appendUniqueRows,
    createLocalChanges,
    paginationError,
    splitOverfetchedPage,
} from "./paginatedRows";

describe("createLocalChanges", () => {
    const rows = (...ids: string[]) => ids.map((id) => ({ id, name: id }));

    it("keeps a row the screen took out from coming back with a read", () => {
        const local = createLocalChanges<{ id: string; name: string }>();
        const read = rows("a", "b", "c");
        expect(local.apply(read)).toBe(read);

        local.track(rows("a", "b", "c"), rows("a", "c"));
        expect(local.apply(read)).toEqual(rows("a", "c"));
    });

    it("counts a row again once the screen puts it back, or the list starts over", () => {
        const local = createLocalChanges<{ id: string; name: string }>();
        local.track(rows("a", "b"), rows("a"));
        local.track(rows("a"), rows("a", "b"));
        expect(local.apply(rows("a", "b"))).toEqual(rows("a", "b"));

        local.track(rows("a", "b"), []);
        local.clear();
        expect(local.apply(rows("a", "b"))).toEqual(rows("a", "b"));
    });

    it("keeps what the screen changed over a read that began before the change", () => {
        const local = createLocalChanges<{ id: string; name: string }>();
        const shown = rows("a", "b");
        local.readBegins();
        // Only a row that is a different object was changed.
        local.track(shown, [shown[0], { id: "b", name: "Renamed" }]);
        expect(local.apply(rows("a", "b"))).toEqual([
            { id: "a", name: "a" },
            { id: "b", name: "Renamed" },
        ]);

        // The next read began after the change, and has it.
        local.readBegins();
        const later = [{ id: "a", name: "a" }, { id: "b", name: "Renamed again elsewhere" }];
        expect(local.apply(later)).toBe(later);
    });

    it("keeps only the fields the screen changed, and the read's word on the rest", () => {
        type Row = { id: string; name: string; count?: number };
        const local = createLocalChanges<Row>();
        const shown: Row[] = [{ id: "a", name: "a", count: 1 }];
        local.readBegins();
        // Saved here: a new name. The count is as the screen last knew it.
        const renamed = [{ ...shown[0], name: "Renamed" }];
        local.track(shown, renamed);
        // A copy with nothing different is no change at all.
        local.track(renamed, [{ ...renamed[0] }]);
        // The read knows of a document added elsewhere.
        expect(local.apply([{ id: "a", name: "a", count: 2 }])).toEqual([
            { id: "a", name: "Renamed", count: 2 },
        ]);

        // A second change before the read lands is kept with the first.
        local.track(renamed, [{ id: "a", name: "Renamed" }]);
        expect(local.apply([{ id: "a", name: "a", count: 2 }])).toEqual([
            { id: "a", name: "Renamed", count: undefined },
        ]);
    });

    it("forgets a change to a row the screen then takes out", () => {
        const local = createLocalChanges<{ id: string; name: string }>();
        const shown = rows("a", "b");
        const renamed = [shown[0], { id: "b", name: "Renamed" }];
        local.track(shown, renamed);
        local.track(renamed, [shown[0]]);
        local.track([shown[0]], [shown[0], shown[1]]);
        expect(local.apply(rows("a", "b"))).toEqual(rows("a", "b"));
    });
});

describe("paginatedRows", () => {
    it("splits an over-fetched page and reports whether another page exists", () => {
        expect(splitOverfetchedPage([1, 2, 3], 2)).toEqual({
            rows: [1, 2],
            hasMore: true,
        });
        expect(splitOverfetchedPage([1, 2], 2)).toEqual({
            rows: [1, 2],
            hasMore: false,
        });
    });

    it("appends only rows whose IDs have not already been loaded", () => {
        expect(
            appendUniqueRows(
                [{ id: "one", value: 1 }],
                [
                    { id: "one", value: 2 },
                    { id: "two", value: 2 },
                ],
            ),
        ).toEqual([
            { id: "one", value: 1 },
            { id: "two", value: 2 },
        ]);
    });

    it("preserves Error instances and wraps non-errors with the fallback", () => {
        const original = new Error("network failed");
        expect(paginationError(original, "fallback")).toBe(original);
        expect(paginationError("failure", "fallback")).toEqual(
            new Error("fallback"),
        );
    });
});
