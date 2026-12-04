/** Whether this backend is the one the desktop app runs on the user's own machine. */
export function isDesktopBackend(): boolean {
    return process.env.MIKE_DESKTOP_BACKEND === "1";
}

/**
 * Providers the desktop app does not offer. The Vercel AI Gateway: the
 * desktop would reach it through a different endpoint from the web's, where
 * its promise not to train on prompts is unverified.
 */
const NOT_OFFERED_ON_DESKTOP: ReadonlySet<string> = new Set(["vercel"]);

/** Whether this backend offers `provider`: the web every one, the desktop all but a few. */
export function isProviderOffered(provider: string): boolean {
    return !(isDesktopBackend() && NOT_OFFERED_ON_DESKTOP.has(provider));
}

/** What a request for a model of a provider the desktop app does not offer is told. */
export function notOfferedOnDesktopMessage(label: string): string {
    return `${label} models are not available in the desktop app. Select another model.`;
}
