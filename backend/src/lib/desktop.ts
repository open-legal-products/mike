/** Whether this backend is the one the desktop app runs on the user's own machine. */
export function isDesktopBackend(): boolean {
    return process.env.MIKE_DESKTOP_BACKEND === "1";
}

/**
 * Whether this desktop backend's model calls run on Pi: always, unless a
 * developer comparing the layers set MIKE_DESKTOP_MODEL_LAYER=ai-sdk.
 */
export function usesDesktopPi(): boolean {
    return (
        isDesktopBackend() &&
        process.env.MIKE_DESKTOP_MODEL_LAYER?.trim().toLowerCase() !== "ai-sdk"
    );
}
