// @vitest-environment node
//
// Desktop build test — what the desktop app is built without, executable.
//
// The desktop app is this same source built with MIKE_DESKTOP_BUILD=1
// (frontend/desktopBuild.ts, applied in next.config.ts). It has no sign-in
// pages, no sharing and no organizations, and those are left out of the
// build, not hidden in it. Three things keep them out, and each has a rule
// here:
//
//   1. A page, layout or route in a file ending `.web.tsx` is not one of the
//      desktop app's. The list of those files is written out below, so
//      adding or removing one is a decision someone made, and the pages the
//      desktop app cannot do without are checked to be on its own list.
//   2. Nothing the desktop app's pages import, directly or through any
//      number of modules, is one of the web app's sharing, organization or
//      sign-in modules. The imports are followed the way the desktop build
//      resolves them: `@/app/components/sharing` is
//      src/app/components/sharing/desktop.ts there.
//   3. That module's two halves, index.ts for the web app and desktop.ts for
//      the desktop app, export the same names, and every other module
//      reaches the web half only by the one name the build swaps.
//
// A type-only import is erased before anything is bundled, so it is not
// followed. `lib/mikeApi.ts` holds the web app's sharing and organization
// requests beside every other request; the bundler drops the ones nothing
// calls, which is what rule 2 is for.
//
// The faithful check is the desktop build itself
// (desktop/scripts/build-local-stack.sh). This is the fast one that names
// the import chain.

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { SHARING_SEAM, pageExtensions } from "../../desktopBuild";

const FRONTEND = resolve(__dirname, "../..");
const REPO = resolve(FRONTEND, "..");
const SRC = join(FRONTEND, "src");
const APP = join(SRC, "app");

const toPosix = (p: string) => p.split(sep).join("/");
const rel = (file: string) => toPosix(relative(FRONTEND, file));

const SEAM_WEB = join(FRONTEND, SHARING_SEAM.web);
const SEAM_DESKTOP = join(FRONTEND, SHARING_SEAM.desktop);
const SEAM_DIR = `${toPosix(dirname(SHARING_SEAM.web))}/`;

/** The shared packages, by the names tsconfig.json maps. */
const PACKAGES: Record<string, string> = {
    "@mike/ui": join(REPO, "packages/ui/src/index.ts"),
    "@mike/client": join(REPO, "packages/client/src/index.ts"),
};

// --- Rule 1: the pages --------------------------------------------------

/** The files Next treats as part of a route, by name without ending. */
const ROUTE_FILES = new Set([
    "page",
    "layout",
    "route",
    "not-found",
    "error",
    "global-error",
    "loading",
    "template",
    "default",
]);

/**
 * The web app's own pages and layouts, relative to src/app. Sign-in and
 * account recovery, first-run setup, the organizations area, and the two
 * Settings pages for them.
 */
const WEB_ONLY_ROUTE_FILES = [
    "(pages)/organizations/[id]/page.web.tsx",
    "(pages)/organizations/[id]/settings/(sections)/general/page.web.tsx",
    "(pages)/organizations/[id]/settings/(sections)/layout.web.tsx",
    "(pages)/organizations/[id]/settings/(sections)/page.web.tsx",
    "(pages)/organizations/[id]/settings/(sections)/privacy-data/page.web.tsx",
    "(pages)/organizations/[id]/settings/(sections)/providers/page.web.tsx",
    "(pages)/organizations/[id]/settings/(sections)/usage/page.web.tsx",
    "(pages)/organizations/[id]/settings/audit/page.web.tsx",
    "(pages)/organizations/[id]/settings/layout.web.tsx",
    "(pages)/organizations/[id]/settings/members/page.web.tsx",
    "(pages)/organizations/[id]/settings/private-content/page.web.tsx",
    "(pages)/organizations/page.web.tsx",
    "(pages)/settings/organizations/page.web.tsx",
    "(pages)/settings/security/page.web.tsx",
    "auth/callback/page.web.tsx",
    "auth/confirm-email/page.web.tsx",
    "forgot-password/page.web.tsx",
    "login/layout.web.tsx",
    "login/page.web.tsx",
    "login/sso/page.web.tsx",
    "onboarding/invitations/page.web.tsx",
    "reset-password/page.web.tsx",
    "setup/page.web.tsx",
    "signup/check-email/page.web.tsx",
    "signup/layout.web.tsx",
    "signup/page.web.tsx",
    "signup/password/page.web.tsx",
    "verify-mfa/page.web.tsx",
];

/** Pages the desktop app is not the app without. */
const DESKTOP_PAGES = [
    "/assistant",
    "/projects",
    "/library",
    "/tabular-reviews",
    "/skills",
    "/playbooks",
    "/history",
    "/settings",
];

function walk(dir: string, out: string[] = []): string[] {
    for (const name of readdirSync(dir)) {
        const file = join(dir, name);
        if (statSync(file).isDirectory()) walk(file, out);
        else out.push(file);
    }
    return out;
}

/** The route files a build with these page endings picks up. */
function routeFiles(endings: string[]): string[] {
    return walk(APP).filter((file) => {
        const name = file.slice(file.lastIndexOf(sep) + 1);
        const dot = name.indexOf(".");
        return (
            dot > 0 &&
            ROUTE_FILES.has(name.slice(0, dot)) &&
            endings.includes(name.slice(dot + 1))
        );
    });
}

/** `(pages)/projects/[id]/page.tsx` is the page at `/projects/[id]`. */
function pagePath(file: string): string {
    const segments = toPosix(relative(APP, dirname(file)))
        .split("/")
        .filter((segment) => segment && !/^\(.*\)$/.test(segment));
    return `/${segments.join("/")}`;
}

const isPage = (file: string) => /[\\/]page\.[^\\/]+$/.test(file);

// --- Rule 2: what the desktop app's pages import ------------------------

/**
 * The web app's sharing, organization and sign-in modules: a pattern over
 * the path relative to frontend/, and what the module is.
 */
const WEB_ONLY_MODULES: { pattern: RegExp; what: string }[] = [
    {
        pattern: /\.web\.tsx?$/,
        what: "a page, layout or module of the web app only",
    },
    {
        pattern: /^src\/app\/components\/sharing\/(?!desktop\.tsx?$)/,
        what: "the web half of the sharing controls",
    },
    {
        pattern: /^src\/app\/components\/organizations\//,
        what: "an organization's settings, members and keys",
    },
    {
        pattern:
            /^src\/app\/components\/modals\/(AccessModal|AccessEditor|CreateAccessStep|AccessVisibilityField)\.tsx$/,
        what: "choosing who has access to something",
    },
    {
        pattern:
            /^src\/app\/components\/assistant\/(ChatAccessModal|LeaveChatPopup)\.tsx$/,
        what: "sharing a chat, or leaving one shared with you",
    },
    {
        pattern: /^src\/app\/components\/shared\/AddUserInput\.tsx$/,
        what: "looking a person up by email to share with",
    },
    {
        pattern: /^src\/app\/components\/shared\/PersonFilter\.tsx$/,
        what: "filtering a list by who created an item",
    },
    {
        pattern: /^src\/app\/components\/shared\/(AccessScopeLabel|CreatorLabel)\.tsx$/,
        what: "the Access and Creator columns",
    },
    {
        pattern: /^src\/app\/components\/shared\/WorkspaceMenuIcon\.tsx$/,
        what: "the workspace switcher's icons",
    },
    {
        pattern: /^src\/app\/components\/history\/HistoryActorFilter\.tsx$/,
        what: "filtering History by person",
    },
    {
        pattern:
            /^src\/app\/components\/settings\/(ManagedByOrganization|WorkspaceScopePending)\.tsx$/,
        what: "Settings as shown in an organization's workspace",
    },
    {
        pattern: /^src\/app\/components\/settings\/PasswordSettingsSection\.tsx$/,
        what: "changing the sign-in password",
    },
    {
        pattern:
            /^src\/app\/components\/auth\/(OnboardingInvitations|GoogleAuthButton|SsoAuthButton)\.tsx$/,
        what: "onboarding's invitations step and the sign-in buttons",
    },
    {
        pattern: /^src\/app\/onboarding\/invitationsStep\.ts$/,
        what: "whether onboarding has an invitations step",
    },
    {
        pattern:
            /^src\/app\/hooks\/(useOrganizationInvitationCount|useOrganizationLogo)\.ts$/,
        what: "an organization's invitations and logo",
    },
    {
        pattern: /^src\/app\/hooks\/(useSignInOptions|useMailedToken)\.ts$/,
        what: "the sign-in pages' options and emailed links",
    },
    {
        pattern:
            /^src\/app\/(contexts\/SignInProviderHintContext\.tsx|lib\/signInProviderHint\.ts|lib\/authRedirects\.ts)$/,
        what: "the sign-in pages' provider hint and redirects",
    },
    {
        pattern: /^src\/app\/lib\/(organizationSettingsSearch|organizationAreaName)\.ts$/,
        what: "an organization's settings search and area name",
    },
    // Not here: lib/orgLogoImage.ts. Despite its name it prepares any
    // cropped picture, and the profile photo, which the desktop app keeps,
    // is cropped with it.
];

const webOnly = (file: string) => {
    const path = rel(file);
    return WEB_ONLY_MODULES.find(({ pattern }) => pattern.test(path)) ?? null;
};

const SOURCE = /\.(tsx?|jsx?|mts|cts)$/;
const RESOLVE_ENDINGS = ["tsx", "ts", "jsx", "js"];

type Import = { specifier: string; typeOnly: boolean };

/** Every import, re-export, `import()` and `require()` of a literal. */
function importsOf(file: string): Import[] {
    const source = ts.createSourceFile(
        file,
        readFileSync(file, "utf8"),
        ts.ScriptTarget.Latest,
        true,
        /x$/.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const out: Import[] = [];
    const allTypes = (elements: readonly { isTypeOnly: boolean }[]) =>
        elements.length > 0 && elements.every((element) => element.isTypeOnly);
    const visit = (node: ts.Node) => {
        if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
            const clause = node.importClause;
            const bindings = clause?.namedBindings;
            out.push({
                specifier: node.moduleSpecifier.text,
                typeOnly:
                    !!clause &&
                    (clause.isTypeOnly ||
                        (!clause.name &&
                            !!bindings &&
                            ts.isNamedImports(bindings) &&
                            allTypes(bindings.elements))),
            });
        } else if (
            ts.isExportDeclaration(node) &&
            node.moduleSpecifier &&
            ts.isStringLiteral(node.moduleSpecifier)
        ) {
            const clause = node.exportClause;
            out.push({
                specifier: node.moduleSpecifier.text,
                typeOnly:
                    node.isTypeOnly ||
                    (!!clause && ts.isNamedExports(clause) && allTypes(clause.elements)),
            });
        } else if (
            ts.isCallExpression(node) &&
            node.arguments.length > 0 &&
            ts.isStringLiteralLike(node.arguments[0]) &&
            (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
                (ts.isIdentifier(node.expression) && node.expression.text === "require"))
        ) {
            out.push({ specifier: node.arguments[0].text, typeOnly: false });
        }
        ts.forEachChild(node, visit);
    };
    visit(source);
    return out;
}

function fileAt(base: string): string | null {
    if (existsSync(base) && statSync(base).isFile()) return base;
    for (const ending of RESOLVE_ENDINGS) {
        if (existsSync(`${base}.${ending}`)) return `${base}.${ending}`;
    }
    for (const ending of RESOLVE_ENDINGS) {
        const index = join(base, `index.${ending}`);
        if (existsSync(index)) return index;
    }
    return null;
}

/** The file an import names, or null for a package from node_modules. */
function resolveImport(from: string, specifier: string): string | null {
    if (specifier in PACKAGES) return PACKAGES[specifier];
    if (specifier.startsWith("@/")) return fileAt(join(SRC, specifier.slice(2)));
    if (specifier.startsWith(".")) return fileAt(resolve(dirname(from), specifier));
    return null;
}

/** As the desktop build resolves it: the seam's web half is its desktop half. */
function resolveForDesktop(from: string, specifier: string): string | null {
    const file = resolveImport(from, specifier);
    return file === SEAM_WEB ? SEAM_DESKTOP : file;
}

/** Every module the entries reach, each with the module that led to it. */
function reachableFrom(entries: string[]): Map<string, string | null> {
    const cameFrom = new Map<string, string | null>(
        entries.map((entry) => [entry, null]),
    );
    const queue = [...entries];
    for (let file = queue.shift(); file; file = queue.shift()) {
        if (!SOURCE.test(file)) continue;
        for (const { specifier, typeOnly } of importsOf(file)) {
            if (typeOnly) continue;
            const target = resolveForDesktop(file, specifier);
            if (target && !cameFrom.has(target)) {
                cameFrom.set(target, file);
                queue.push(target);
            }
        }
    }
    return cameFrom;
}

function chainTo(file: string, cameFrom: Map<string, string | null>): string {
    const chain: string[] = [];
    for (let at: string | null | undefined = file; at; at = cameFrom.get(at)) {
        chain.push(rel(at));
    }
    return chain.reverse().join("\n      -> ");
}

// --- Rule 3: the seam ---------------------------------------------------

/** `value Name` or `type Name` for each name a module exports. */
function exportedNames(file: string): string[] {
    const source = ts.createSourceFile(
        file,
        readFileSync(file, "utf8"),
        ts.ScriptTarget.Latest,
        true,
    );
    const names: string[] = [];
    const exported = (node: ts.Node) =>
        ts.canHaveModifiers(node) &&
        !!ts.getModifiers(node)?.some(
            (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
        );
    for (const node of source.statements) {
        if (ts.isExportDeclaration(node)) {
            expect(
                node.exportClause && ts.isNamedExports(node.exportClause),
                `${rel(file)} must name each export, so the two halves can be compared`,
            ).toBe(true);
            for (const element of (node.exportClause as ts.NamedExports).elements) {
                const kind = node.isTypeOnly || element.isTypeOnly ? "type" : "value";
                names.push(`${kind} ${element.name.text}`);
            }
        } else if (ts.isVariableStatement(node) && exported(node)) {
            for (const declaration of node.declarationList.declarations) {
                if (ts.isIdentifier(declaration.name)) {
                    names.push(`value ${declaration.name.text}`);
                }
            }
        } else if (
            (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) &&
            exported(node) &&
            node.name
        ) {
            names.push(`value ${node.name.text}`);
        } else if (
            (ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) &&
            exported(node)
        ) {
            names.push(`type ${node.name.text}`);
        }
    }
    return names.sort();
}

const isTest = (file: string) =>
    /\.(test|spec)\.tsx?$/.test(file) || /[\\/]__tests__[\\/]/.test(file);

describe("desktop build", () => {
    const desktopRouteFiles = routeFiles(pageExtensions(true));
    const webRouteFiles = routeFiles(pageExtensions(false));

    it("rule 1: the web app's own pages are exactly the listed ones", () => {
        const desktop = new Set(desktopRouteFiles);
        const webOnlyRouteFiles = webRouteFiles
            .filter((file) => !desktop.has(file))
            .map((file) => toPosix(relative(APP, file)))
            .sort();
        expect(
            webOnlyRouteFiles,
            "The pages and layouts the desktop app is built without changed. " +
                "A file ending `.web.tsx` is left out of the desktop build: if " +
                "that is what the page should be, add it to WEB_ONLY_ROUTE_FILES " +
                "in this test; if the desktop app should have it, name it " +
                "without `.web`.",
        ).toEqual([...WEB_ONLY_ROUTE_FILES].sort());
    });

    it("rule 1: the desktop app keeps its own pages", () => {
        const pages = new Set(desktopRouteFiles.filter(isPage).map(pagePath));
        const missing = DESKTOP_PAGES.filter((page) => !pages.has(page));
        expect(
            missing,
            "A page the desktop app needs is not built for it. It was renamed " +
                "to `.web.tsx` or removed.",
        ).toEqual([]);
        // The web app's list has every desktop page too: `.web` only adds.
        const webPages = new Set(webRouteFiles.filter(isPage).map(pagePath));
        expect([...pages].filter((page) => !webPages.has(page))).toEqual([]);
    });

    it("rule 2: nothing the desktop app's pages import is a sharing, organization or sign-in module", () => {
        const entries = [
            ...desktopRouteFiles,
            ...readdirSync(SRC)
                .filter((name) => /^instrumentation(-client)?\.ts$/.test(name))
                .map((name) => join(SRC, name)),
        ];
        const cameFrom = reachableFrom(entries);
        // The walk must have gone somewhere, or it proves nothing.
        expect(cameFrom.has(SEAM_DESKTOP), "the desktop half of the seam is in use").toBe(true);
        expect(cameFrom.has(SEAM_WEB)).toBe(false);
        expect(cameFrom.size).toBeGreaterThan(300);

        const violations = [...cameFrom.keys()]
            .map((file) => ({ file, rule: webOnly(file) }))
            .filter(({ rule }) => rule !== null)
            .map(({ file, rule }) => `${rule!.what}:\n         ${chainTo(file, cameFrom)}`);
        expect(
            violations,
            "A page of the desktop app imports a module that belongs to the web " +
                "app only, so the desktop build would contain it. The chain " +
                "below runs from the page to that module. A screen both apps " +
                `draw takes such a control from "${SHARING_SEAM.specifier}", ` +
                "which the desktop build replaces with " +
                `${SHARING_SEAM.desktop}; add the control to both halves there, ` +
                "or keep it out of the shared screen with DESKTOP from " +
                "@/app/lib/target.",
        ).toEqual([]);
    });

    it("rule 3: the two halves of the sharing module export the same names", () => {
        expect(exportedNames(SEAM_DESKTOP)).toEqual(exportedNames(SEAM_WEB));
    });

    it("rule 3: the desktop half imports nothing but types from the web app's modules", () => {
        const values = importsOf(SEAM_DESKTOP)
            .filter(({ typeOnly }) => !typeOnly)
            .map(({ specifier }) => resolveImport(SEAM_DESKTOP, specifier))
            .filter((file): file is string => !!file && webOnly(file) !== null)
            .map(rel);
        expect(values).toEqual([]);
    });

    it("rule 3: the sharing module is imported only by the name the build swaps", () => {
        // The Turbopack build swaps the module by this specifier, and the
        // webpack build by the file it resolves to. Any other spelling, or a
        // file beside it, would bring the web half into the desktop build.
        const files = [
            ...walk(SRC),
            ...walk(join(REPO, "packages/ui/src")),
            ...walk(join(REPO, "packages/client/src")),
        ].filter((file) => SOURCE.test(file) && !isTest(file));
        const violations: string[] = [];
        for (const file of files) {
            if (rel(file).startsWith(SEAM_DIR) || webOnly(file)) continue;
            for (const { specifier } of importsOf(file)) {
                const target = resolveImport(file, specifier);
                if (!target || !rel(target).startsWith(SEAM_DIR)) continue;
                if (specifier !== SHARING_SEAM.specifier) {
                    violations.push(`${rel(file)} -> ${specifier}`);
                }
            }
        }
        expect(
            violations,
            `Import the sharing controls from "${SHARING_SEAM.specifier}" exactly. ` +
                "A deeper path, or a relative one, is not replaced in the desktop " +
                "build.",
        ).toEqual([]);
    });
});
