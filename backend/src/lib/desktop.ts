/** Whether this backend is the one the desktop app runs on the user's own machine. */
export function isDesktopBackend(): boolean {
    return process.env.MIKE_DESKTOP_BACKEND === "1";
}
