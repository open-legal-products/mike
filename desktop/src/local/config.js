// Shared constants for the self-contained local stack.
//
// Fixed ports keep local service wiring stable across launches. The supervisor
// supplies these URLs at runtime; the frontend uses its same-origin /api
// gateway and carries no Supabase keys. Port conflicts fail startup.

const path = require("path");

const PORTS = {
  postgres: 42810,
  gotrue: 42811,
  postgrest: 42812,
  gateway: 42813, // backend-only Supabase auth/data gateway
  backend: 42814,
  frontend: 42815,
};

const FRONTEND_URL = `http://localhost:${PORTS.frontend}`;
const GATEWAY_URL = `http://localhost:${PORTS.gateway}`;
const BACKEND_URL = `http://localhost:${PORTS.backend}`;

// Where the binaries and built app live. Dev mode runs straight out of the
// repo checkout; the packaged app carries the same layout in resources.
function stackPaths(app, platform = process.platform) {
  const repoRoot = path.resolve(__dirname, "..", "..", "..");
  const base = app.isPackaged
    ? path.join(process.resourcesPath, "local-stack")
    : path.join(repoRoot, "desktop", "local-stack");
  const bin = path.join(base, "bin");
  const pgBin = path.join(bin, "pg", "bin");
  const windows = platform === "win32";
  return {
    bin,
    pgBin,
    postgres: path.join(pgBin, windows ? "mike-postgres.exe" : "postgres"),
    initdb: path.join(pgBin, windows ? "initdb.exe" : "initdb"),
    gotrue: path.join(bin, windows ? "gotrue.exe" : "gotrue"),
    gotrueMigrations: path.join(bin, "gotrue-migrations"),
    // Windows resolves libpq.dll and its dependencies beside the executable.
    postgrest: windows ? path.join(pgBin, "postgrest.exe") : path.join(bin, "postgrest"),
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

// Keep a live database, files and secrets out of Windows roaming profiles.
// The shell keeps its original settings path. Explicit test profiles always
// contain their own workspace, even when LOCALAPPDATA is present.
function dataPaths(app, platform = process.platform, env = process.env) {
  const base = platform === "win32" && !env.MIKE_USER_DATA_DIR && env.LOCALAPPDATA
    ? path.join(env.LOCALAPPDATA, "Mike")
    : app.getPath("userData");
  const root = path.join(base, "local");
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
  GATEWAY_URL,
  BACKEND_URL,
  stackPaths,
  dataPaths,
};
