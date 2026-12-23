import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { expect, it } from "vitest";

// A second `Db` driver is written against tools/db-surface-inventory.{json,md}.
// A query that uses something new has to show up there, or that driver breaks
// at run time on a method, embed or RPC nobody listed.
it("the committed data-handle inventory matches the code", { timeout: 180_000 }, () => {
  const backend = resolve(__dirname, "../..");
  const run = spawnSync(process.execPath, ["tools/db-surface-inventory.mjs", "--check"], {
    cwd: backend,
    encoding: "utf8",
  });
  expect(run.stderr).toBe("");
  expect(run.status).toBe(0);
});
