// Shared constants for the local services.
//
// Mike runs three of them on this computer: Postgres, the backend and the web
// server. The backend connects to Postgres itself and handles sign-in itself,
// so nothing stands between them. Fixed ports keep the wiring stable across
// launches; a port that is taken fails the start.

const fs = require("fs");
const path = require("path");

const PORTS = {
  postgres: 42810,
  backend: 42814,
  frontend: 42815,
};

const FRONTEND_URL = `http://localhost:${PORTS.frontend}`;
const BACKEND_URL = `http://localhost:${PORTS.backend}`;

// Where the binaries and built app live. Dev mode runs straight out of the
// repo checkout; the packaged app carries the same layout in resources.
function stackPaths(app) {
  const repoRoot = path.resolve(__dirname, "..", "..", "..");
  const base = app.isPackaged
    ? path.join(process.resourcesPath, "local-stack")
    : path.join(repoRoot, "desktop", "local-stack");
  return {
    bin: path.join(base, "bin"),
    pgBin: path.join(base, "bin", "pg", "bin"),
    backendDir: app.isPackaged
      ? path.join(base, "app", "backend")
      : path.join(repoRoot, "backend"),
    // Next traces the standalone server from the repository root (the
    // Turbopack root in frontend/next.config.ts), so the server sits under a
    // frontend/ directory inside the standalone output, beside the traced
    // node_modules it resolves through.
    frontendStandalone: app.isPackaged
      ? path.join(base, "app", "frontend", "frontend")
      : path.join(repoRoot, "frontend", ".next", "standalone", "frontend"),
  };
}

/** A Postgres program by name: `postgres`, `initdb` or `pg_ctl`. */
function pgProgram(paths, name, platform = process.platform) {
  return path.join(paths.pgBin, platform === "win32" ? `${name}.exe` : name);
}

/** Whether this copy of the app carries the services that run Mike here. */
function stackAvailable(app) {
  const paths = stackPaths(app);
  return (
    fs.existsSync(pgProgram(paths, "postgres")) &&
    fs.existsSync(path.join(paths.backendDir, "dist", "index.js")) &&
    fs.existsSync(path.join(paths.frontendStandalone, "server.js"))
  );
}

// Per-install mutable state, quarantined under userData/local so wiping it
// resets the local product without touching shell settings.
function dataPaths(app) {
  const root = path.join(app.getPath("userData"), "local");
  return {
    root,
    pgdata: path.join(root, "pgdata"),
    storage: path.join(root, "storage"),
    logs: path.join(root, "logs"),
    secretsFile: path.join(root, "secrets.json"),
  };
}

module.exports = {
  PORTS,
  FRONTEND_URL,
  BACKEND_URL,
  stackPaths,
  pgProgram,
  stackAvailable,
  dataPaths,
};
