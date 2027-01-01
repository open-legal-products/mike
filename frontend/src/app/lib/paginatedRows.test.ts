import { describe, expect, it } from "vitest";
import {
    appendUniqueRows,
    createRemovedRows,
    paginationError,
    splitOverfetchedPage,
} from "./paginatedRows";

describe("createRemovedRows", () => {
    const rows = (...ids: string[]) => ids.map((id) => ({ id }));

    it("keeps a row the screen took out from coming back with a read", () => {
        const removed = createRemovedRows<{ id: string }>();
        const read = rows("a", "b", "c");
        expect(removed.without(read)).toBe(read);

        removed.track(rows("a", "b", "c"), rows("a", "c"));
        expect(removed.without(read)).toEqual(rows("a", "c"));
    });

    it("counts a row again once the screen puts it back, or the list starts over", () => {
        const removed = createRemovedRows<{ id: string }>();
        removed.track(rows("a", "b"), rows("a"));
        removed.track(rows("a"), rows("a", "b"));
        expect(removed.without(rows("a", "b"))).toEqual(rows("a", "b"));

        removed.track(rows("a", "b"), []);
        removed.clear();
        expect(removed.without(rows("a", "b"))).toEqual(rows("a", "b"));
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
