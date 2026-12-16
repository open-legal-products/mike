// conversion transport — implementation behind the module facade.
import type { Worker } from "bullmq";
import { CONVERSION_QUEUE, type AppJobDelivery } from "../lib/queue/appJobsQueue";
import { createDeliveryWorker } from "./appJobsWorker";

/**
 * Runs conversion.convert rows delivered on the conversion queue, two at a
 * time. A delivery carries only the db_jobs id: the worker claims the row and
 * converts what the row says (runConversionJob through the registry handler),
 * with the runner's retries and its permanent-failure hook (markConversionFailed).
 */
let worker: Worker<AppJobDelivery> | null = null;

export function createConversionWorker(): Worker<AppJobDelivery> {
    if (worker) return worker;
    worker = createDeliveryWorker(CONVERSION_QUEUE, 2, "conversion-worker");
    return worker;
}

export async function stopConversionWorker(): Promise<void> {
    if (worker) {
        await worker.close();
        worker = null;
    }
}
