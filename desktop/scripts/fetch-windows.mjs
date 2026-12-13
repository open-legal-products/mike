// Windows x64 counterpart of fetch-local-stack.sh. The Windows tar.exe
// (libarchive) reads both the npm tarball and the PostgREST release zip.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fetchServiceNotices } from "./fetch-service-notices.mjs";

const pg = "17.10.0-beta.17";
const postgrest = "v14.12";
const gotrue = "v2.189.0";
const postgresOnly = process.env.MIKE_LOCAL_FETCH_ONLY === "postgres";
const tar = process.platform === "win32" ? path.join(process.env.SystemRoot, "System32", "tar.exe") : "tar";
const work = mkdtempSync(path.join(os.tmpdir(), "mike-windows-"));
const bin = path.join(work, "bin");
const pgBin = path.join(bin, "pg", "bin");
const auth = path.join(work, `auth-${gotrue.slice(1)}`);

async function extract(url, sha256, directory = work) {
  console.log(`==> Fetching ${url}`);
  const response = await fetch(url, { signal: AbortSignal.timeout(180_000) });
  if (!response.ok) throw new Error(`Download failed (${response.status}): ${url}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (createHash("sha256").update(bytes).digest("hex") !== sha256) {
    throw new Error(`SHA-256 mismatch for ${url}`);
  }
  const archive = path.join(work, "download");
  writeFileSync(archive, bytes);
  execFileSync(tar, ["-xf", archive], { cwd: directory, stdio: "inherit" });
}

function buildGo(output, ...args) {
  // Both builds use the pinned Auth go.mod and go.sum for x/sys/windows.
  execFileSync("go", ["build", "-mod=readonly", "-trimpath", "-o", output, ...args], {
    cwd: auth, stdio: "inherit",
    env: { ...process.env, CGO_ENABLED: "0", GOOS: "windows", GOARCH: "amd64" },
  });
}

async function prepare() {
  mkdirSync(bin);
  await extract(
    `https://registry.npmjs.org/@embedded-postgres/windows-x64/-/windows-x64-${pg}.tgz`,
    "262161722259e884ec238d9dfb163fec84b9f474649e207238af97b7fcdf62f7",
  );
  renameSync(path.join(work, "package", "native"), path.join(bin, "pg"));
  for (const extension of ["pgcrypto", "pg_trgm"]) {
    accessSync(path.join(bin, "pg", "share", "extension", `${extension}.control`));
    accessSync(path.join(bin, "pg", "lib", `${extension}.dll`));
  }
  if (process.platform === "win32") {
    for (const tool of ["postgres", "initdb", "pg_ctl"]) {
      execFileSync(path.join(pgBin, `${tool}.exe`), ["--version"], { stdio: "inherit" });
    }
  }

  await extract(
    `https://codeload.github.com/supabase/auth/tar.gz/refs/tags/${gotrue}`,
    "26bfe2f8c5ae5b340bbb2472567ab8eb33e7ee63c5a4064450f694d020f68af3",
  );
  buildGo(path.join(pgBin, "mike-postgres.exe"), path.join(import.meta.dirname, "postgres_windows.go"));
  // Go and the pinned golang.org/x/sys module carry the same BSD notice.
  const goRoot = execFileSync("go", ["env", "GOROOT"], { cwd: auth, encoding: "utf8" }).trim();
  cpSync(path.join(goRoot, "LICENSE"), path.join(bin, "Go-LICENSE"));
  if (postgresOnly) return;

  // GoTrue's single listener uses Unix SO_REUSEPORT. On Windows use Go's
  // default TCP listener, keeping its address, context and shutdown logic.
  const serve = path.join(auth, "cmd", "serve_cmd.go");
  const source = readFileSync(serve, "utf8")
    .replace('\t"syscall"\n', "")
    .replace('\t"golang.org/x/sys/unix"\n\n', "")
    .replace(/lc := net\.ListenConfig\{[\s\S]*?\n\t\}/, "lc := net.ListenConfig{}");
  writeFileSync(serve, source);
  const version = `-ldflags=-X github.com/supabase/auth/internal/utilities.Version=${gotrue}`;
  buildGo(path.join(bin, "gotrue.exe"), version, ".");
  renameSync(path.join(auth, "migrations"), path.join(bin, "gotrue-migrations"));

  // Windows resolves libpq.dll and its dependencies beside the executable.
  // Keep PostgREST there, independent of other Postgres installs on PATH.
  accessSync(path.join(pgBin, "libpq.dll"));
  await extract(
    `https://github.com/PostgREST/postgrest/releases/download/${postgrest}/postgrest-${postgrest}-windows-x86-64.zip`,
    "0265772defae0fc24615ccb1e5a40c3f81d59f8f2fbc57ab20ac8e1d1aa7d0a3",
    pgBin,
  );
  if (process.platform === "win32") {
    execFileSync(path.join(pgBin, "postgrest.exe"), ["--version"], { stdio: "inherit" });
    execFileSync(path.join(bin, "gotrue.exe"), ["version"], { stdio: "inherit" });
  }
  await fetchServiceNotices(path.join(bin, "notices"), [pg, postgrest, gotrue]);
}

try {
  await prepare();
  const destination = path.resolve(import.meta.dirname, "../local-stack/bin");
  // A database-only fetch must preserve an already built workspace, including
  // postgrest.exe beside libpq.dll. Full builds replace the entire service tree.
  if (!postgresOnly) rmSync(destination, { recursive: true, force: true, maxRetries: 3 });
  cpSync(bin, destination, { recursive: true });
  console.log(`==> Staged Windows x64 services in ${destination}`);
} finally {
  rmSync(work, { recursive: true, force: true, maxRetries: 3 });
}
