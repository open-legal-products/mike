import { readFile } from "node:fs/promises";
import { AppError } from "../appError";
import { ExtractionBusyError, withExtractionSlot } from "../extraction/isolated";
import { googleDriveLimits } from "./googleDriveLimits";
import { GoogleDriveUserError } from "./googleDriveHttp";

const BUSY_MESSAGE = "Google Drive file readers are busy. Please try again.";
const UNREADABLE_MESSAGE =
    "This Drive file could not be read within the processing limits. Open it in Google Drive.";

let activeReads = 0;

/** Parse an untrusted Drive binary on the isolated parser process
 * (lib/extraction/isolated.ts): off the API event loop, without application
 * credentials, under its memory limit and, where EXTRACTION_USER_ID is set
 * (the backend image), as the parser user, which cannot read the backend's
 * environment from /proc. At most two files are held in memory at once, and a
 * read gives up after the parse deadline, waiting or parsing. */
export async function extractGoogleDriveBinary(
    filename: string,
    mimeType: string,
): Promise<string> {
    if (activeReads >= 2) throw new GoogleDriveUserError(BUSY_MESSAGE);
    activeReads++;
    const limits = googleDriveLimits();
    try {
        const file = await readFile(filename);
        const bytes = file.buffer.slice(
            file.byteOffset,
            file.byteOffset + file.byteLength,
        ) as ArrayBuffer;
        const text = await withExtractionSlot(
            { interactive: true, waitMs: limits.parseMs },
            (extract) =>
                mimeType === "application/pdf"
                    ? extract("drivePdfText", bytes, {
                          timeoutMs: limits.parseMs,
                      })
                    : extract("driveDocxText", bytes, {
                          timeoutMs: limits.parseMs,
                          maxExpandedBytes: limits.expandedBytes,
                      }),
        );
        // Include one extra character so the caller can report truncation.
        return text.slice(0, 60_001);
    } catch (error) {
        if (error instanceof ExtractionBusyError)
            throw new GoogleDriveUserError(BUSY_MESSAGE);
        // The operator's to fix, not the file's: report it as it is.
        if (
            error instanceof AppError &&
            error.kind === "extraction.parser_unavailable"
        )
            throw error;
        throw new GoogleDriveUserError(UNREADABLE_MESSAGE);
    } finally {
        activeReads--;
    }
}
