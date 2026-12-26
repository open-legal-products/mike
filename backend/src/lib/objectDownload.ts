// Answering a download by streaming a stored object to the client, shared by
// the routes that hand out a stored file whole (the download links and
// finished exports).

import type { Request, Response } from "express";
import type { Readable } from "node:stream";
import {
    StorageOperationError,
    buildContentDisposition,
    headFile,
    openFileStream,
} from "./storage";
import { pipeToResponse } from "./pipeToResponse";

/**
 * A stored object to download: what the response headers need, and a way to
 * open the bytes. Opening is deferred so a conditional or HEAD request can be
 * answered from the metadata without reading the object.
 */
export type ObjectDownload = {
    size: number;
    etag: string | null;
    contentType: string;
    filename: string;
    /**
     * Open the object as a stream. Rejects (StorageOperationError) when the
     * store cannot serve it, before any byte is produced; `signal` releases
     * the read when the client goes away.
     */
    open: (signal: AbortSignal) => Promise<Readable>;
};

/**
 * The object at `key` as a download, or null when it is not there. A HEAD,
 * not a read: the bytes are streamed to the client later, never held whole,
 * so the object may be larger than anything Mike reads into memory.
 */
export async function describeStoredObject(
    key: string,
    file: { filename: string; contentType: string },
): Promise<ObjectDownload | null> {
    const head = await headFile(key);
    if (!head) return null;
    return {
        size: head.size,
        etag: head.etag,
        contentType: file.contentType,
        filename: file.filename,
        open: (signal) => openFileStream(key, { signal }),
    };
}

/**
 * Answer a download by streaming the object to the client, so a large file
 * costs a few chunks of memory rather than the whole object.
 *
 * - A matching If-None-Match answers 304, and HEAD answers headers only,
 *   both without reading the object.
 * - The object is opened before any header is written, so a store that
 *   cannot serve it fails into the router's error handler as an ordinary
 *   500 instead of a dropped connection.
 * - A failure after the first byte can no longer change the status: the
 *   socket and the storage read are destroyed (the client sees a short body
 *   against its Content-Length), and the error is reported.
 * - A client that disconnects aborts the storage read; that is not a
 *   failure, so nothing is reported.
 */
export async function sendObjectDownload(
    req: Request,
    res: Response,
    download: ObjectDownload,
): Promise<void> {
    if (download.etag) {
        res.setHeader("ETag", download.etag);
        if (req.fresh) return void res.status(304).end();
    }
    const headers = () => {
        res.setHeader("Content-Type", download.contentType);
        res.setHeader("Content-Length", String(download.size));
        res.setHeader(
            "Content-Disposition",
            buildContentDisposition("attachment", download.filename),
        );
    };
    if (req.method === "HEAD") {
        headers();
        return void res.end();
    }

    const clientGone = new AbortController();
    res.once("close", () => {
        if (!res.writableFinished) clientGone.abort();
    });
    let body;
    try {
        body = await download.open(clientGone.signal);
    } catch (error) {
        // The client left while storage opened the object: nobody to answer.
        if (clientGone.signal.aborted) return;
        // The error answer is JSON, not this object: drop its validator.
        res.removeHeader("ETag");
        throw error;
    }
    headers();
    try {
        // Not `pipeline(body, res)`: see pipeToResponse (MIKE-BACKEND-5F).
        await pipeToResponse(body, res);
    } catch (error) {
        if (!(error instanceof StorageOperationError)) {
            // The client going away mid-transfer (premature close, EPIPE):
            // the storage read has already been released.
            return;
        }
        if (!res.headersSent) {
            // Nothing is on the wire, so the error answer is JSON: drop the
            // headers that describe the object.
            for (const name of [
                "ETag",
                "Content-Type",
                "Content-Length",
                "Content-Disposition",
            ]) {
                res.removeHeader(name);
            }
        }
        throw error;
    }
}
