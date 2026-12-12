import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { assertModuleUrlUse, assertNoAiSdk, stageFrontendFile, thirdPartyNotices } from "../../scripts/bundle-support.mjs";

test("standalone staging keeps assets and package notices on both platforms", () => {
  for (const paths of [path.win32, path.posix]) {
    const include = (file) => stageFrontendFile(paths.join("frontend", file));
    assert.equal(include("server.js"), true);
    assert.equal(include(".next/static/chunks/main.js"), true);
    assert.equal(include("public/reference.md"), true);
    assert.equal(include("node_modules/pkg/LICENSE.md"), true);
    assert.equal(include("node_modules/pkg/THIRD_PARTY.md"), true);
    assert.equal(include("node_modules/pkg/index.d.mts"), false);
    assert.equal(include("node_modules/pkg/index.js.map"), false);
    assert.equal(include(".next/server/app/page.js.nft.json"), false);
    assert.equal(include(".env.local"), false);
  }
});

test("Windows paths preserve bundle checks and third-party notices", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "Mike bundle "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pkg = "node_modules/@scope/pkg";
  const dir = path.join(root, pkg);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "package.json"), JSON.stringify({ version: "1.0.0", license: "MIT" }));
  await writeFile(path.join(dir, "LICENSE"), "Original license");
  const input = path.win32.join(pkg, "module.js");
  const notices = await thirdPartyNotices(root, [input, pkg + "/index.js"], []);
  assert.equal(notices.packages, 1);
  assert.match(notices.text, /Original license/);
  assert.throws(() => assertNoAiSdk([path.win32.join(pkg, "node_modules/@ai-sdk/core/package.json")]), /AI SDK/);
  const source = `// ${input}\r\nuse(moduleUrl)`;
  assertModuleUrlUse("main.js", source, "moduleUrl", new Set([pkg + "/module.js"]));
  assert.throws(() => assertModuleUrlUse("main.js", source, "moduleUrl", new Set()), /resolve paths/);
});
