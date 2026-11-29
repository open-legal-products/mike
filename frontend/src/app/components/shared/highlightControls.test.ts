import { describe, expect, it, vi } from "vitest";
import { citationControls, editControls } from "./highlightControls";
import type { Citation, EditAnnotation, EditTarget } from "./types";

const citation = (ref: number) => ({ ref, document_id: `doc-${ref}` }) as Citation;
const target = (id: string, status: EditAnnotation["status"] = "pending"): EditTarget => ({
    edit: { edit_id: id, document_id: "doc", status } as EditAnnotation,
    filename: "Lease.docx",
});

describe("citationControls", () => {
    const siblings = [citation(3), citation(1), citation(2)];
    const controls = (ref: number, others = siblings) => {
        const open = vi.fn();
        const close = vi.fn();
        return { open, close, ...citationControls({ citation: citation(ref), siblings: others, open, close }) };
    };

    it("steps in the order the citations are numbered, across documents", () => {
        const { onPrevious, onNext, open } = controls(2);
        onPrevious?.();
        expect(open).toHaveBeenLastCalledWith(siblings[1]);
        onNext?.();
        expect(open).toHaveBeenLastCalledWith(siblings[0]);
    });

    it("stops at either end", () => {
        expect(controls(1).onPrevious).toBeUndefined();
        expect(controls(1).onNext).toBeDefined();
        expect(controls(3).onNext).toBeUndefined();
    });

    it("has nowhere to step without the rest of its answer", () => {
        for (const others of [[], [citation(8), citation(9)]]) {
            const { onPrevious, onNext, onClose, close } = controls(2, others);
            expect(onPrevious).toBeUndefined();
            expect(onNext).toBeUndefined();
            onClose();
            expect(close).toHaveBeenCalledOnce();
        }
    });
});

describe("editControls", () => {
    const siblings = [target("a"), target("b", "accepted"), target("c"), target("d")];
    const controls = (index: number, statuses = {}) => {
        const open = vi.fn();
        const close = vi.fn();
        return {
            open,
            close,
            ...editControls({ edit: siblings[index].edit, siblings, statuses, busy: false, open, close }),
        };
    };

    it("steps over changes already accepted or rejected, however recently", () => {
        const { onPrevious, onNext, open } = controls(2);
        onPrevious?.();
        expect(open).toHaveBeenLastCalledWith(siblings[0]);
        onNext?.();
        expect(open).toHaveBeenLastCalledWith(siblings[3]);
        expect(controls(2, { d: "rejected" }).onNext).toBeUndefined();
    });

    it("reports the change's own latest status", () => {
        expect(controls(0).edit?.status).toBe("pending");
        expect(controls(0, { a: "rejected" }).edit?.status).toBe("rejected");
    });

    it("moves on to the next pending change, then back, then closes", () => {
        const first = controls(0);
        first.edit?.onAdvance();
        expect(first.open).toHaveBeenCalledWith(siblings[2]);
        const last = controls(3);
        last.edit?.onAdvance();
        expect(last.open).toHaveBeenCalledWith(siblings[2]);
        const only = controls(0, { c: "accepted", d: "accepted" });
        only.edit?.onAdvance();
        expect(only.open).not.toHaveBeenCalled();
        expect(only.close).toHaveBeenCalledOnce();
    });
});
