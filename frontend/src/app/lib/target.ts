/**
 * Whether this build is the desktop app's pages (see `desktopBuild.ts` at the
 * root of the frontend). The value is fixed when the app is built, so what a
 * screen leaves out for the desktop app is not in its bundle at all.
 *
 * The desktop app has no sign-in pages, no sharing and no organizations.
 */
export const DESKTOP = process.env.NEXT_PUBLIC_MIKE_DESKTOP === "1";
