// Architecture fitness test — the backend's layering rules, executable.
//
// Conventions are worthless if nothing checks them. This test walks every
// TypeScript file under `src/`, reads its import statements, and fails when a
// file crosses a boundary the module layout forbids. It needs no lint plugin
// or dependency-cruiser: a directory walk and a syntax parser make the
// rules in `AGENTS.md` ("Backend Structure") load-bearing.
//
// The rules:
//
//   1. `lib/` is the shared kernel. It never imports from `modules/`.
//   2. A module is reached from outside only through its facade
//      (`modules/<domain>/<name>.service.ts`). Another module, a worker, a
//      job — none of them may import a module's topic files. The one other
//      entry point is `*.routes.ts`, and only `app.ts` may import it: that is
//      how a module's HTTP surface gets mounted.
//   3. Everything in a module except its `*.routes.ts` files is HTTP-agnostic:
//      no `express` import, no `req`/`res`.
//   4. Route files parse requests and map results; they never query the
//      database. Counted, not banned outright, so the debt that remains is
//      visible and can only shrink (a ratchet).
//   5. Facades re-export by name. `export *` hides what a module exposes.
//   6. `middleware/` is request plumbing; it depends on `lib/`, not on
//      domain modules.
//   7. `src/routes/` no longer exists. New HTTP surfaces are modules.
//   8. Document-version writes and lifecycle RPCs belong to documents.
//   9. Object storage is reached only through the `lib/storage.ts` facade.
//      Transports live in `lib/storage/` and are imported by nothing else,
//      and only the S3 adapter talks to the AWS SDK, so a fork can swap the
//      backend with `setStorageAdapter()` without any call site bypassing it.
//  10. Data, request auth and admin auth are separate seams. Only the drivers
//      behind them hold the Supabase client that can do all three, so no
//      caller can depend on the database also being the auth provider.
//  11. Only the direct driver talks to Postgres itself. SQL written anywhere
//      else would run on one driver and not the other.
//
// Each rule has an explicit allowlist. Adding to an allowlist is a reviewable
// decision with a comment explaining why; silently widening one is not.

import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

import { dependencies, loadSourceParser, readPaths, resolveDependency, type Paths } from "./helpers/sourceDependencies";

const SRC = resolve(__dirname, "..");

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === "node_modules") continue;
      walk(full, out);
    } else if (/\.(ts|mts|cts)$/.test(entry) && !/\.d\.ts$/.test(entry)) {
      out.push(full);
    }
  }
  return out;
}

const ALL_FILES = walk(SRC).map((f) => relative(SRC, f).split(sep).join("/"));
const isTestFile = (f: string) => /(^|\/)__tests__\//.test(f) || /\.test\.ts$/.test(f);
const PRODUCTION_FILES = ALL_FILES.filter((f) => !isTestFile(f));

function read(file: string): string {
  return readFileSync(join(SRC, file), "utf8");
}

let PATHS: Paths;
beforeAll(async () => {
  await loadSourceParser();
  PATHS = readPaths(resolve(SRC, "../tsconfig.json"));
});
function importsOf(file: string): string[] {
  return dependencies(read(file), file).map(({ specifier }) => {
    const resolved = resolveDependency(join(SRC, file), specifier, resolve(SRC, ".."), PATHS);
    return resolved ? relative(SRC, resolved).split(sep).join("/").replace(/\.[cm]?[jt]sx?$/, "") : specifier;
  });
}

const moduleOf = (file: string): string | null => {
  const m = /^modules\/([^/]+)\//.exec(file);
  return m ? m[1] : null;
};

/** The single facade file of a module, e.g. `modules/chat/chat.service`. */
function facadeOf(domain: string): string {
  const dir = join(SRC, "modules", domain);
  const facades = readdirSync(dir).filter((f) => /\.service\.ts$/.test(f));
  if (facades.length !== 1) {
    throw new Error(
      `modules/${domain} must have exactly one *.service.ts facade, found: ${facades.join(", ") || "none"}`,
    );
  }
  return `modules/${domain}/${facades[0].replace(/\.ts$/, "")}`;
}

const MODULES = existsSync(join(SRC, "modules"))
  ? readdirSync(join(SRC, "modules")).filter((d) =>
      statSync(join(SRC, "modules", d)).isDirectory(),
    )
  : [];

describe("backend architecture", () => {
  it("domain implementations cannot import application workflows or their own facade", () => {
    const offenders: string[] = [];
    for (const file of PRODUCTION_FILES) {
      const domain = moduleOf(file);
      if (!domain || /\.routes\.ts$/.test(file)) continue;
      for (const spec of importsOf(file)) {
        if (spec.startsWith("application/") || spec === facadeOf(domain)) offenders.push(`${file} -> ${spec}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("application workflows are HTTP-agnostic", () => {
    expect(PRODUCTION_FILES.filter(f => f.startsWith("application/") && importsOf(f).includes("express"))).toEqual([]);
  });

  it("credential consumers use its public API", () => {
    const offenders: string[] = [];
    for (const file of PRODUCTION_FILES.filter(f => !f.startsWith("lib/providerCredentials/"))) {
      for (const spec of importsOf(file)) if (spec.startsWith("lib/providerCredentials/") && spec !== "lib/providerCredentials/index") offenders.push(`${file} -> ${spec}`);
    }
    expect(offenders).toEqual([]);
  });

  it("every module has exactly one facade and at least one routes file", () => {
    for (const domain of MODULES) {
      expect(() => facadeOf(domain)).not.toThrow();
      const files = readdirSync(join(SRC, "modules", domain));
      expect(
        files.some((f) => /\.routes\.ts$/.test(f)),
        `modules/${domain} has no *.routes.ts`,
      ).toBe(true);
    }
  });

  it("rule 1: lib/ never imports from modules/", () => {
    const offenders: string[] = [];
    for (const file of PRODUCTION_FILES.filter((f) => f.startsWith("lib/"))) {
      for (const spec of importsOf(file)) {
        if (spec.startsWith("modules/") || spec.startsWith("application/")) offenders.push(`${file} -> ${spec}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("rule 2: a module is imported from outside only through its facade", () => {
    const offenders: string[] = [];
    for (const file of PRODUCTION_FILES) {
      const own = moduleOf(file);
      for (const spec of importsOf(file)) {
        const target = moduleOf(spec + "/");
        if (!target || target === own) continue;
        if (spec === facadeOf(target)) continue;
        // app.ts mounts routers; a routes file is a module's HTTP entry point.
        // signInApp.ts is the same for the sign-in process, which mounts one.
        if ((file === "app.ts" || file === "signInApp.ts") && /\.routes$/.test(spec)) continue;
        offenders.push(`${file} -> ${spec}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("rule 3: only *.routes.ts inside a module may import express", () => {
    const ALLOWED = new Set<string>([
      // The tabular generate stream writes SSE frames while it runs
      // extraction; the streaming loop is the documented layering exception
      // (see the file header). It takes `res` explicitly rather than hiding
      // it in a closure so the exception stays visible at the call site.
      "modules/tabular/tabular.generateStream.ts",
    ]);
    const offenders: string[] = [];
    for (const file of PRODUCTION_FILES) {
      if (!file.startsWith("modules/")) continue;
      if (/\.routes\.ts$/.test(file) || ALLOWED.has(file)) continue;
      const specs = importsOf(file);
      if (specs.includes("express")) offenders.push(file);
      const text = read(file);
      if (/\bres\.(status|json|setHeader|send|write)\(/.test(text))
        offenders.push(`${file} (writes to res)`);
    }
    expect(offenders).toEqual([]);
  });

  it("rule 4: route files do not query the database (ratchet)", () => {
    // Remaining inline queries per routes file. A number may go DOWN when a
    // handler is moved behind its service; it must never go up. Delete the
    // entry when the file reaches zero.
    const BASELINE: Record<string, number> = {};
    const counts: Record<string, number> = {};
    for (const file of PRODUCTION_FILES) {
      if (!/\.routes\.ts$/.test(file)) continue;
      const text = read(file);
      const n = (text.match(/\.(from|rpc)\(\s*["']/g) ?? []).length;
      if (n > 0) counts[file] = n;
    }
    const regressions = Object.entries(counts)
      .filter(([file, n]) => n > (BASELINE[file] ?? 0))
      .map(([file, n]) => `${file}: ${n} > baseline ${BASELINE[file] ?? 0}`);
    expect(regressions).toEqual([]);
    const stale = Object.entries(BASELINE)
      .filter(([file, n]) => (counts[file] ?? 0) < n)
      .map(([file, n]) => `${file}: baseline ${n} is stale, now ${counts[file] ?? 0}`);
    expect(stale, "lower the baseline so the ratchet keeps its teeth").toEqual([]);
  });

  it("rule 5: facades re-export by name, never `export *`", () => {
    const offenders = MODULES.map((d) => `${facadeOf(d)}.ts`).filter((f) =>
      /^\s*export\s+\*\s+from/m.test(read(f)),
    );
    expect(offenders).toEqual([]);
  });

  it("rule 6: middleware/ never imports from modules/", () => {
    const offenders: string[] = [];
    for (const file of PRODUCTION_FILES.filter((f) => f.startsWith("middleware/"))) {
      for (const spec of importsOf(file)) {
        if (spec.startsWith("modules/") || spec.startsWith("application/")) offenders.push(`${file} -> ${spec}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("rule 7: src/routes/ is gone; HTTP surfaces are modules", () => {
    expect(existsSync(join(SRC, "routes"))).toBe(false);
  });

  it("document version mutations belong to the documents module", () => {
    const directWrite = /\.from\(\s*["']document_versions["']\s*\)\s*\.(insert|upsert|update|delete)\s*\(/;
    const lifecycleRpc = /\.rpc\(\s*["'](?:create_document_versions?|activate_document_version|delete_document_version)["']/;
    const offenders = PRODUCTION_FILES.filter((file) =>
      !file.startsWith("modules/documents/") &&
      (directWrite.test(read(file)) || lifecycleRpc.test(read(file))),
    );
    expect(offenders).toEqual([]);
  });

  it("rule 9: object storage is reached only through lib/storage.ts", () => {
    const offenders: string[] = [];
    for (const file of PRODUCTION_FILES) {
      // The storage broker is the far side of the facade: the process that
      // holds the bucket keys for the API, so it builds the transports itself.
      const inTransport =
        file.startsWith("lib/storage/") ||
        file.startsWith("lib/storageBroker/") ||
        file === "storageBroker.ts";
      for (const spec of importsOf(file)) {
        if (spec.startsWith("@aws-sdk/") && file !== "lib/storage/s3.ts") {
          offenders.push(`${file} -> ${spec}`);
        }
        if (
          spec.startsWith("lib/storage/") &&
          file !== "lib/storage.ts" &&
          !inTransport
        ) {
          offenders.push(`${file} -> ${spec}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("rule 10: only the drivers hold a Supabase client", () => {
    // Everything that may import @supabase/*, type-only imports included.
    const SUPABASE_USERS = new Set<string>([
      "lib/supabaseServiceClient.ts",
      "lib/authSession.ts",
      "lib/storage/supabase.ts",
      // DB_ACCESS_MODE=user: the handle that acts as one signed-in user, and
      // the publishable-key client that verifies a token. They are built from
      // the publishable key, never the service-role one, which is why they are
      // not the service client above.
      "lib/userDb.ts",
      // The same handle for the storage broker, which may not load lib/userDb.ts
      // (roleSecrets.contract.test.ts).
      "lib/storageBroker/userClient.ts",
    ]);
    const SERVICE_CLIENT_USERS = new Set(["lib/db/supabase.ts", "lib/auth/admin.ts", "lib/auth/request.ts"]);
    const offenders: string[] = [];
    for (const file of PRODUCTION_FILES) {
      for (const spec of importsOf(file)) {
        if (spec.startsWith("@supabase/") && !SUPABASE_USERS.has(file)) offenders.push(`${file} -> ${spec}`);
        if (spec === "lib/supabaseServiceClient" && !SERVICE_CLIENT_USERS.has(file)) offenders.push(`${file} -> ${spec}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("rule 11: only the direct driver loads pg, and only when it is used", () => {
    const users = PRODUCTION_FILES.filter((file) => importsOf(file).includes("pg"));
    expect(users).toEqual(["lib/db/postgres/pool.ts"]);
    const pool = read(users[0]);
    // `import type` is erased; the one that loads it waits for a statement.
    expect(pool.match(/^import (?!type).*"pg"/m)).toBeNull();
    expect(pool).toContain('await import("pg")');
  });

  it("rule 12: the access mode is asked at a listed seam only (ratchet)", () => {
    // Calls to requestsActAsUser() per file. A rule is implemented once, in a
    // database function both modes call; a file listed here still has two
    // paths, for the reason beside it, and a parity suite
    // (__tests__/integration/modeParity*.supabase.test.ts) where both paths
    // answer a request. A number may go DOWN; delete the entry at zero.
    const SEAMS: Record<string, number> = {
      // Which handle and which verifier a request gets.
      "lib/supabase.ts": 1,
      "lib/auth/admin.ts": 1,
      "lib/auth/request.ts": 1,
      "middleware/auth.ts": 2,
      "modules/auth/auth.routes.ts": 2,
      // Queue wake-ups and inline fallbacks only the secret key can do.
      "modules/documents/documents.cleanupJobs.ts": 1,
      "modules/documents/documents.indexing.ts": 1,
      "application/accounts/deleteAccount.ts": 2,
      // Tables closed to a signed-in user, read or written through functions
      // that return the same rows; with the secret key the table is used.
      "lib/personalOrgs.ts": 2,
      "lib/providerCredentials/enabled.ts": 1,
      "lib/providerCredentials/store.ts": 2,
      "lib/storedCredentials.ts": 2,
      "lib/routerModels.ts": 1,
      "lib/contentAccess.ts": 1, // a tabular review's grants
      "lib/orgPrivateContent.ts": 1, // the guarded entry point of the same verdict
      // Profiles: the lookup functions always return photos, which the
      // secret-key reads leave out where they are not shown.
      "lib/userLookup.ts": 1,
      "lib/auditExport.ts": 3,
      "modules/usage/usage.service.ts": 1,
      // The function does more or other than the secret-key path, so
      // using it for both would change what the deployment's own handle does.
      "lib/audit.ts": 1, // size and format limits
      "lib/authHandoff.ts": 1, // a failed cleanup would fail the ticket
      "application/exports/exportArtifacts.ts": 1, // files removed by a queued job
      "application/exports/requestExport.ts": 1, // audit rights checked inside get_export_job
      "application/organizations/purgeContent.ts": 1, // owner-only purge functions
      "modules/user/user.mfa.ts": 1, // the factor is read from Auth
      "modules/playbooks/playbooks.operations.ts": 2, // the job queue is read directly
      "modules/playbooks/playbooks.sources.ts": 1, // the function builds and checks the row
      // An answer's row: written directly, or bound to a run the database
      // opens for the signed-in user.
      "modules/chat/engine/routeStreaming.ts": 3,
      "modules/project-chat/projectChat.service.ts": 2,
      // Waiting on a database function that judges what TypeScript judges
      // here (confirmed addresses, roster order); the parity suites pin the
      // difference.
      "modules/skills/skills.sharing.ts": 2,
      "modules/playbooks/playbooks.sharing.ts": 3,
      "modules/projects/projects.access.ts": 1,
    };
    const counts: Record<string, number> = {};
    for (const file of PRODUCTION_FILES) {
      if (file === "lib/requestAccessMode.ts") continue;
      const n = (read(file).match(/\brequestsActAsUser\(\)/g) ?? []).length;
      if (n > 0) counts[file] = n;
    }
    const added = Object.entries(counts)
      .filter(([file, n]) => n > (SEAMS[file] ?? 0))
      .map(([file, n]) => `${file}: ${n} > ${SEAMS[file] ?? 0}`);
    expect(added, "call the database function in both modes instead (docs/backend-architecture.md, Database access mode)").toEqual([]);
    const stale = Object.entries(SEAMS)
      .filter(([file, n]) => (counts[file] ?? 0) < n)
      .map(([file, n]) => `${file}: listed ${n}, now ${counts[file] ?? 0}`);
    expect(stale, "lower the number so the ratchet keeps its teeth").toEqual([]);
  });
});
