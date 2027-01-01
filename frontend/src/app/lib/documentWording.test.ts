import { describe, expect, it } from "vitest";
import {
    ADD_WORD,
    ADD_WORD_LOWER,
    ADDED_WORD,
    ADDED_WORD_LOWER,
    ADDING_WORD,
    DOCUMENT_ADD_OPERATION,
    REQUEST_DOCUMENTS_LABEL,
    addWording,
} from "./documentWording";

// The web app sends a document to a server, and keeps saying so.
describe("the web app's word for adding documents", () => {
    it("is Upload in every form", () => {
        expect([ADD_WORD, ADD_WORD_LOWER, ADDING_WORD, ADDED_WORD, ADDED_WORD_LOWER]).toEqual([
            "Upload",
            "upload",
            "Uploading",
            "Uploaded",
            "uploaded",
        ]);
        expect(DOCUMENT_ADD_OPERATION).toBe("Document upload");
        expect(REQUEST_DOCUMENTS_LABEL).toBe("Request document upload");
    });

    it("leaves a shared sentence as it was written", () => {
        const sentence = "Lease.pdf could not be uploaded. Please try again.";
        expect(addWording(sentence)).toBe(sentence);
    });
});
