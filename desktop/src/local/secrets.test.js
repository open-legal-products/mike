const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { loadOrCreateSecrets } = require("./secrets");

function tempFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mike-secrets-"));
  return path.join(dir, "local", "secrets.json");
}

test("mints and persists secrets only when the file does not exist", () => {
  const file = tempFile();
  const first = loadOrCreateSecrets(file);
  assert.equal(first.version, 2);
  for (const key of ["dbOwnerPassword", "dbAppPassword", "dbAuthPassword", "dbAccountsPassword", "authSessionSecret", "accountPassword"]) {
    assert.ok(first[key], key);
  }
  // Each database login has its own password, and no two installs share one.
  assert.equal(new Set([first.dbOwnerPassword, first.dbAppPassword, first.dbAuthPassword, first.dbAccountsPassword]).size, 4);
  assert.notEqual(loadOrCreateSecrets(tempFile()).dbOwnerPassword, first.dbOwnerPassword);
  assert.deepEqual(loadOrCreateSecrets(file), first);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ["secrets.json"]);
});

// pgdata was initialised with the stored passwords: minting fresh secrets
// over a damaged file would lock the user out of their own workspace.
test("refuses to replace a secrets file it cannot use", () => {
  const file = tempFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "");
  assert.throws(() => loadOrCreateSecrets(file), /not valid JSON/);
  fs.writeFileSync(file, JSON.stringify({ version: 2 }));
  assert.throws(() => loadOrCreateSecrets(file), /is invalid/);
  assert.equal(fs.readFileSync(file, "utf8"), JSON.stringify({ version: 2 }));
});
