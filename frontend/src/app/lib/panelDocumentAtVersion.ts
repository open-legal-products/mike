import type { DocumentVersion } from "./mikeApi";
import type { PanelDocument } from "@/app/components/shared/types";
import { resolvePanelDocumentType } from "./documentViewType";

/** Selecting a version changes the preview, never the document's active version. */
export function panelDocumentAtVersion(
    document: PanelDocument,
    version: DocumentVersion,
): PanelDocument {
    const title = version.filename ?? document.title;
    return {
        ...document,
        title,
        type: resolvePanelDocumentType({
            filename: title,
            fileType: version.file_type,
        }),
        version_id: version.id,
        version_number: version.version_number,
        // A quote belongs to the version it was produced against.
        quote: undefined,
    };
}
