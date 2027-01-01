// What makes a build of this app the desktop app's.
//
// The desktop app is one person's work on their own computer: it has no
// sign-in pages, no sharing and no organizations. Its pages are built from
// this same source with MIKE_DESKTOP_BUILD=1 (desktop/scripts/
// build-local-stack.sh), which changes three things, all decided here and
// applied in next.config.ts:
//
//   1. Its list of pages. A page, layout or route whose file ends `.web.tsx`
//      or `.web.ts` belongs to the web app only and is not built.
//   2. `DESKTOP` in src/app/lib/target.ts is true, so the screens both
//      targets share leave out what the desktop app does not have.
//   3. The sharing controls those screens draw come from
//      src/app/components/sharing, which the desktop build replaces with
//      src/app/components/sharing/desktop.ts: the same names, drawing nothing.
//
// src/__tests__/desktopBuild.test.ts follows the imports from the desktop
// app's pages and fails if any of them reaches a module of the web app's
// sharing, organization or sign-in screens.

/** Set to "1" for a desktop build. */
export const DESKTOP_BUILD_ENV = "MIKE_DESKTOP_BUILD";

export function isDesktopBuild(env: NodeJS.ProcessEnv = process.env): boolean {
    return env[DESKTOP_BUILD_ENV] === "1";
}

const SOURCE_EXTENSIONS = ["tsx", "ts", "jsx", "js"];

/** The endings that make a file a page, layout or route, for each target. */
export function pageExtensions(desktop: boolean): string[] {
    return desktop ? SOURCE_EXTENSIONS : ["web.tsx", "web.ts", ...SOURCE_EXTENSIONS];
}

/**
 * The one module the desktop build swaps, by the name every importer uses
 * and by its files, relative to this directory.
 */
export const SHARING_SEAM = {
    specifier: "@/app/components/sharing",
    web: "src/app/components/sharing/index.ts",
    desktop: "src/app/components/sharing/desktop.ts",
} as const;
