// scripts/e2e-local-stack.sh points the backend at the Supabase CLI's throwaway
// stack, on the machine of a developer who may have a database of their own set.
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse as parseEnv } from "dotenv";

const repoRoot = path.resolve(__dirname, "../../..");
const OWN = "postgres://mike_app:x@127.0.0.1:9/mine";
const STATUS = JSON.stringify({ DB_URL: "postgres://cli", API_URL: "http://cli", ANON_KEY: "anon", SERVICE_ROLE_KEY: "service" });

describe.skipIf(process.platform === "win32" || spawnSync("jq", ["--version"]).status !== 0)("scripts/e2e-local-stack.sh", () => {
  let work: string;
  beforeEach(() => {
    work = mkdtempSync(path.join(os.tmpdir(), "e2e-local-stack-"));
    for (const directory of ["backend/supabase", "frontend", "bin"]) mkdirSync(path.join(work, directory), { recursive: true });
    cpSync(path.join(repoRoot, "scripts"), path.join(work, "scripts"), { recursive: true });
    writeFileSync(path.join(work, "backend/supabase/config.toml"), "");
    // Docker and psql do nothing. Of npx it is what the CLI answers, and which
    // settings everything else is started with.
    const npx = `case "$*" in *"status -o json") echo '${STATUS}' ;; "supabase "*) ;; *) env >"$SEEN/$1" ;; esac`;
    for (const [name, body] of Object.entries({ docker: "", psql: "", npx })) {
      writeFileSync(path.join(work, "bin", name), `#!/usr/bin/env bash\n${body}\n`);
      chmodSync(path.join(work, "bin", name), 0o755);
    }
  });
  afterEach(() => rmSync(work, { recursive: true, force: true }));

  it.each([
    ["the shell", { MIKE_DATABASE_URL: OWN, DB_DRIVER: "postgres", AUTH_DRIVER: "builtin" }, ""],
    ["backend/.env", {}, `MIKE_DATABASE_URL=${OWN}\nAUTH_DRIVER=builtin\n`],
  ])("keeps the skill sync, the backend and the browser tests off a database that %s names", (_, shell, file) => {
    writeFileSync(path.join(work, "backend/.env"), `STORAGE_DRIVER=local\n${file}`);
    const { status, stderr } = spawnSync("bash", [path.join(work, "scripts/e2e-local-stack.sh")], {
      env: { PATH: `${path.join(work, "bin")}:${process.env.PATH}`, MIKE_GC: "0", SEEN: work, ...shell }, encoding: "utf8",
    });
    expect(status, stderr).toBe(0);
    const backend = parseEnv(readFileSync(path.join(work, "backend/.env"), "utf8"));
    expect(backend.SUPABASE_URL).toBe("http://cli");
    for (const started of ["tsx", "playwright"]) {
      // As dotenv does: the file only fills in what the environment lacks.
      const settings = { ...backend, ...parseEnv(readFileSync(path.join(work, started), "utf8")) };
      expect(settings, started).toMatchObject({ DB_DRIVER: "supabase", AUTH_DRIVER: "supabase" });
    }
    // For a backend started from this file later on.
    expect(backend).toMatchObject({ DB_DRIVER: "supabase", AUTH_DRIVER: "supabase" });
  });
});
