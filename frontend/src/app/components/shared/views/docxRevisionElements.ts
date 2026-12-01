/** A revision can span several rendered runs or lines in EigenPal. */
export function docxRevisionElements(
    root: Element,
    kind: "ins" | "del",
    id?: string | null,
    text?: string,
): HTMLElement[] {
    const selector = kind === "ins"
        ? '[data-revision-kind="insert"]'
        : '[data-revision-kind="delete"]';
    const candidates = Array.from(root.querySelectorAll<HTMLElement>(selector));
    const exact = id == null ? [] : candidates.filter(
        (element) => element.dataset.revisionId === id,
    );
    // An unpainted page can hide the requested ID while an unrelated revision
    // with the same wording is visible. Let the viewer reveal the exact ID.
    if (id != null) return exact;
    const normalize = (value: string) => value.replace(/\s+/g, " ").trim();
    const target = normalize(text ?? "");
    if (!target) return [];
    const match = candidates.find((element) => normalize(element.textContent ?? "") === target)
        ?? candidates.find((element) => normalize(element.textContent ?? "").includes(target));
    return match ? [match] : [];
}

/** What an assistant edit is known by in the document. */
export interface DocxEditMarks {
    ins_w_id?: string | null;
    del_w_id?: string | null;
    /** Every revision id the edit carries, where it has more than those two. */
    w_ids?: readonly string[] | null;
    inserted_text?: string;
    deleted_text?: string;
}

/**
 * Everything EigenPal painted for one assistant edit, in document order: the
 * words it inserted or deleted, the words a font change restyles, and the
 * marks of the paragraphs it added or removed.
 *
 * An edit's first id can sit on a paragraph mark or a formatting change
 * alone, so every id it carries is looked for, whatever kind of revision
 * holds it. An edit without ids is found by its words.
 */
export function docxEditElements(root: Element, edit: DocxEditMarks): HTMLElement[] {
    const ids = new Set(
        [edit.del_w_id, edit.ins_w_id, ...(edit.w_ids ?? [])].filter(
            (id): id is string => id != null && id !== "",
        ),
    );
    if (!ids.size) {
        return [
            ...docxRevisionElements(root, "del", null, edit.deleted_text),
            ...docxRevisionElements(root, "ins", null, edit.inserted_text),
        ];
    }
    const painted = Array.from(root.querySelectorAll<HTMLElement>("[data-revision-id]")).filter(
        (element) =>
            ids.has(element.dataset.revisionId ?? "")
            // A paragraph mark lists every revision made to it.
            || (element.dataset.revisionIds?.split(" ").some((id) => ids.has(id)) ?? false),
    );
    // A font change is marked on its paragraph, its lines and its words
    // alike: the words are the change.
    const marked = new Set(painted);
    const outer = new Set<HTMLElement>();
    for (const element of painted) {
        for (let parent = element.parentElement; parent && parent !== root; parent = parent.parentElement) {
            if (marked.has(parent)) outer.add(parent);
        }
    }
    return painted.filter((element) => !outer.has(element));
}
