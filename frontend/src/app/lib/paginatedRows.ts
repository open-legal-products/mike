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
 * What a screen did to a list by hand: rows it took out, such as ones it
 * is deleting, and rows it changed, such as one it renamed. A read of the
 * list that was already on its way knows neither, and must not undo them.
 */
export function createLocalChanges<T extends { id: string }>() {
    // Taken out, until the screen puts the row back or the list starts over.
    const removed = new Set<string>();
    // Changed since the read now on its way began.
    const changed = new Map<string, T>();
    return {
        /** Notes what a change by the screen took out, put back or altered. */
        track(before: T[], after: T[]) {
            const previous = new Map(before.map((row) => [row.id, row]));
            for (const row of after) {
                removed.delete(row.id);
                const was = previous.get(row.id);
                if (was && was !== row) changed.set(row.id, row);
                previous.delete(row.id);
            }
            for (const id of previous.keys()) {
                removed.add(id);
                changed.delete(id);
            }
        },
        /** A read begins: what the screen changed before it is in its answer. */
        readBegins() {
            changed.clear();
        },
        /** The rows of a read, as the screen has left them meanwhile. */
        apply(rows: T[]) {
            if (!removed.size && !changed.size) return rows;
            return rows
                .filter((row) => !removed.has(row.id))
                .map((row) => changed.get(row.id) ?? row);
        },
        clear() {
            removed.clear();
            changed.clear();
        },
    };
}
