import { createRequire } from "node:module";
import path from "node:path";
import type { NextConfig } from "next";
import { withSentryConfig } from "@sentry/nextjs/config";
import { releaseName } from "@mike/client";
import { securityHeaders } from "./src/app/lib/securityHeaders";
import { SHARING_SEAM, isDesktopBuild, pageExtensions } from "./desktopBuild";

// The repository root: the parent of this directory, here and in the Docker
// image (frontend/Dockerfile mirrors the layout at /app/frontend and
// /app/packages). The shared packages the app imports, @mike/ui and
// @mike/client (packages/ui, packages/client), live there.
const REPO_ROOT = path.resolve(__dirname, "..");

// The version and commit this build is stamped with: MIKE_VERSION and
// GIT_SHA when given, else the checked-in VERSION file and the build
// platform's commit or the checkout's HEAD. Loaded by source path, as the
// Word webpack config does (packages/client/README.md): it reads files, so it
// is not part of the package's browser-safe entry point.
const { resolveBuildIdentity } = createRequire(__filename)(
    path.join(REPO_ROOT, "packages", "client", "src", "releaseName.cjs"),
) as {
    resolveBuildIdentity: (env: NodeJS.ProcessEnv) => { version: string; gitSha: string };
};
const identity = resolveBuildIdentity({
    ...process.env,
    MIKE_VERSION: process.env.MIKE_VERSION || process.env.NEXT_PUBLIC_MIKE_VERSION,
    GIT_SHA: process.env.GIT_SHA || process.env.NEXT_PUBLIC_GIT_SHA,
});

// The desktop app's pages are this app built with MIKE_DESKTOP_BUILD=1: its
// own list of pages, and no sharing or organizations (desktopBuild.ts).
const DESKTOP = isDesktopBuild();

const nextConfig: NextConfig = {
    /* config options here */
    pageExtensions: pageExtensions(DESKTOP),
    // Inlined into the browser bundle (instrumentation-client.ts) and the
    // Next server (errorReporting.ts), so both name the same release.
    env: {
        NEXT_PUBLIC_MIKE_VERSION: identity.version,
        NEXT_PUBLIC_GIT_SHA: identity.gitSha,
        // Read by src/app/lib/target.ts.
        NEXT_PUBLIC_MIKE_DESKTOP: DESKTOP ? "1" : "",
    },
    // Docker and the desktop app package the generated server and its traced dependencies.
    ...(process.env.NEXT_OUTPUT_STANDALONE === "1"
        ? {
              output: "standalone" as const,
              // Sentry registers its Node diagnostics hook by file URL. The
              // standalone trace otherwise omits the hook's ESM dependencies.
              outputFileTracingIncludes: {
                  "/*": [
                      "./node_modules/@sentry/{server-runtime-injection,core,server-utils}/build/esm/**/*.{js,json}",
                      "./node_modules/@sentry/conventions/dist/*.mjs",
                  ],
              },
          }
        : {}),
    reactCompiler: true,
    typescript: {
        // `next build` type-checks this program instead of tsconfig.json. It
        // excludes test files, so the production image (built from an
        // allowlisted Docker context, see Dockerfile) never depends on test
        // fixtures or sibling apps. Tests are type-checked by `npm run
        // typecheck` (tsc over tsconfig.json) in CI instead.
        tsconfigPath: "tsconfig.build.json",
    },
    turbopack: {
        // Turbopack resolves nothing outside its root, and Next uses the same
        // directory as outputFileTracingRoot (the two must agree). The root
        // is therefore the repository, so the tsconfig `paths` aliases for the
        // shared packages resolve; standalone output nests under frontend/.
        root: REPO_ROOT,
        ...(DESKTOP
            ? { resolveAlias: { [SHARING_SEAM.specifier]: `./${SHARING_SEAM.desktop}` } }
            : {}),
    },
    experimental: {
        // Webpack builds (`next build --webpack`, used for the desktop app's
        // standalone server) transpile only files under this directory unless
        // told otherwise; the shared packages live one level up.
        externalDir: true,
    },
    webpack: (config, { webpack }) => {
        if (DESKTOP) {
            // Whatever name an import used, the web app's sharing controls
            // become the desktop app's, which draw nothing.
            const web = path.join(__dirname, SHARING_SEAM.web);
            config.plugins.push(
                new webpack.NormalModuleReplacementPlugin(
                    new RegExp(`${web.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}$`),
                    path.join(__dirname, SHARING_SEAM.desktop),
                ),
            );
        }
        // The shared packages have no node_modules of their own. A bare import
        // from a file under packages/ walks up to the repository root and never
        // reaches this directory's node_modules, so add it as the fallback
        // (word-addin/webpack.config.js does the same for the add-in).
        config.resolve.modules = [
            ...(config.resolve.modules ?? ["node_modules"]),
            path.join(__dirname, "node_modules"),
        ];
        return config;
    },
    // Do not advertise the framework and version in every response.
    poweredByHeader: false,
    async headers() {
        return [
            {
                // Every path except the /api proxy, which forwards the
                // backend's own stricter helmet headers (no-referrer on the
                // OAuth callbacks, default-src 'none'); a rule here would
                // overwrite them.
                source: "/:path((?!api(?:/|$)).*)",
                headers: securityHeaders(process.env.NODE_ENV === "production"),
            },
        ];
    },
    async rewrites() {
        return [
            {
                source: "/sitemap.xml",
                destination: "/api/sitemap/sitemap.xml",
            },
            {
                source: "/sitemap_:slug.xml",
                destination: "/api/sitemap/sitemap_:slug.xml",
            },
        ];
    },
    async redirects() {
        return [
            {
                source: "/account",
                destination: "/settings",
                permanent: true,
            },
            {
                source: "/account/:path*",
                destination: "/settings/:path*",
                permanent: true,
            },
            // Skills were called workflows; saved links still open.
            {
                source: "/workflows",
                destination: "/skills",
                permanent: true,
            },
            {
                source: "/workflows/:path*",
                destination: "/skills/:path*",
                permanent: true,
            },
        ];
    },
    skipTrailingSlashRedirect: true,
};

// Sentry's build plugin wires the instrumentation files above into the
// bundle. Source-map upload (readable stack traces in Sentry) only happens
// when SENTRY_AUTH_TOKEN + SENTRY_ORG + SENTRY_PROJECT are present at build
// time; without them the build is unchanged and no maps leave the machine.
const sourceMapUploadConfigured = Boolean(
    process.env.SENTRY_AUTH_TOKEN &&
        process.env.SENTRY_ORG &&
        process.env.SENTRY_PROJECT,
);

// The release the maps are uploaded under must be the string the SDKs tag
// events with (packages/client/src/sentryEvent.ts reads the same
// variables at runtime), or Sentry files the maps under a release no event
// carries.
const release = releaseName(
    process.env.SENTRY_RELEASE ?? process.env.NEXT_PUBLIC_SENTRY_RELEASE,
    identity.version,
    identity.gitSha,
);

export default withSentryConfig(nextConfig, {
    org: process.env.SENTRY_ORG,
    project: process.env.SENTRY_PROJECT,
    authToken: process.env.SENTRY_AUTH_TOKEN,
    silent: !process.env.CI,
    telemetry: false,
    release: { name: release },
    sourcemaps: {
        disable: !sourceMapUploadConfigured,
        // Upload the maps for debugging, then keep them out of the image.
        deleteSourcemapsAfterUpload: true,
    },
    widenClientFileUpload: sourceMapUploadConfigured,
    // No `tunnelRoute` here: the browser SDK posts to /monitoring explicitly
    // (SENTRY_TUNNEL_PATH in app/lib/errorReporting.ts) and
    // app/monitoring/route.ts forwards the envelope after applying the
    // deployment's runtime opt-out and DSN. That is what lets a published
    // image honour SENTRY_DISABLED and FRONTEND_SENTRY_DSN without a rebuild.
});
