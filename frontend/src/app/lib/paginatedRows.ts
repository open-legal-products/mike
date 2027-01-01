export function splitOverfetchedPage<T>(rows: T[], pageSize: number) {
    return {
        hasMore: rows.length > pageSize,
        rows: rows.slice(0, pageSize),
    };
}

export function appendUniqueRows<T extends { id: string }>(
    current: T[],
    next: T[],
) {
    const existingIds = new Set(current.map((row) => row.id));
    return [...current, ...next.filter((row) => !existingIds.has(row.id))];
}

export function paginationError(value: unknown, fallback: string) {
    return value instanceof Error ? value : new Error(fallback);
}

/**
 * The rows a screen took out of a list by hand, such as ones it is deleting.
 * A read of the list that was already on its way still holds them, and must
 * not put them back; a row the screen puts back itself counts again.
 */
export function createRemovedRows<T extends { id: string }>() {
    const removed = new Set<string>();
    return {
        /** Notes what a change by the screen took out or put back. */
        track(before: T[], after: T[]) {
            const kept = new Set(after.map((row) => row.id));
            for (const row of before) {
                if (!kept.has(row.id)) removed.add(row.id);
            }
            for (const id of kept) removed.delete(id);
        },
        /** The rows of a read, less those the screen took out. */
        without(rows: T[]) {
            return removed.size
                ? rows.filter((row) => !removed.has(row.id))
                : rows;
        },
        clear() {
            removed.clear();
        },
    };
}
