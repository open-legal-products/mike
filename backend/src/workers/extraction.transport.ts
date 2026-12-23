// extraction transport — implementation behind the module facade.
import type { Worker } from "bullmq";
import { EXTRACTION_QUEUE, type AppJobDelivery } from "../lib/queue/appJobsQueue";
import { createDeliveryWorker } from "./appJobsWorker";

/**
 * Runs extraction.extract rows delivered on the extraction queue, three at a
 * time. A delivery carries only the db_jobs id: the worker claims the row and
 * extracts what the row says (runExtractionJob through the registry handler,
 * which maps unreadable, oversized and refused work to a terminal failure),
 * with the runner's retries and its permanent-failure hook
 * (markExtractionJobFailed).
 */
let worker: Worker<AppJobDelivery> | null = null;

export function createExtractionWorker(): Worker<AppJobDelivery> {
    if (worker) return worker;
    worker = createDeliveryWorker(EXTRACTION_QUEUE, 3, "extraction-worker");
    return worker;
}

export async function stopExtractionWorker(): Promise<void> {
    if (worker) {
        await worker.close();
        worker = null;
    }
}
