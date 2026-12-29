// Server-side Sentry bootstrap (Next.js instrumentation hook). Runs once per
// server runtime at boot; `onRequestError` catches errors thrown while
// rendering a route or running a route handler (the /api gateway, sitemaps).
import * as Sentry from "@sentry/nextjs";
import { warnIfBackendOriginUnusable } from "@/app/lib/backendOrigin";

export async function register() {
    if (process.env.NEXT_RUNTIME === "nodejs") {
        await import("../sentry.server.config");
        // The variable is a runtime one; a build has no use for it.
        if (process.env.NEXT_PHASE !== "phase-production-build") {
            warnIfBackendOriginUnusable();
            // Only this runtime has it.
            const { rewriteForwardedFor } = await import("@/app/lib/clientAddress");
            rewriteForwardedFor();
        }
    }
    if (process.env.NEXT_RUNTIME === "edge") {
        await import("../sentry.edge.config");
    }
}

export const onRequestError = Sentry.captureRequestError;
