const assert = require("node:assert/strict");
const test = require("node:test");
const { selfHostedServerUrl, workspaceMode } = require("./workspace");

const hosted = "https://app.mikeoss.com";
const firm = "https://mike.firm.example";

test("a first launch opens this computer's workspace, with no server to choose", () => {
  for (const settings of [{}, { bounds: { width: 1000 } }]) {
    assert.equal(workspaceMode(settings, [], null, true), "local");
    assert.equal(workspaceMode(settings, [], null, false), "pi");
  }
});

test("each saved state from an earlier version opens the workspace the table promises", () => {
  const table = [
    [{ mode: "local" }, "local", "pi"],
    [{ mode: "local", serverUrl: firm }, "local", "pi"],
    [{ mode: "pi" }, "local", "pi"],
    [{ mode: "pi", serverUrl: hosted }, "local", "pi"],
    [{ mode: "remote", serverUrl: hosted }, "local", "pi"],
    [{ mode: "remote", serverUrl: `${hosted}/` }, "local", "pi"],
    [{ mode: "remote", serverUrl: "https://MikeOSS.com." }, "local", "pi"],
    [{ mode: "remote" }, "local", "pi"],
    [{ mode: "remote", serverUrl: firm }, "remote", "remote"],
    [{ mode: "remote", serverUrl: "http://localhost:3000" }, "remote", "remote"],
    [{ serverUrl: hosted }, "local", "pi"],
    [{ serverUrl: firm }, "remote", "remote"],
    [{ serverUrl: "  " }, "local", "pi"],
  ];
  for (const [settings, full, shellOnly] of table) {
    assert.equal(workspaceMode(settings, [], null, true), full, JSON.stringify(settings));
    assert.equal(workspaceMode(settings, [], null, false), shellOnly, JSON.stringify(settings));
  }
});

test("explicit startup options override saved choices for this launch", () => {
  assert.equal(workspaceMode({ mode: "remote", serverUrl: firm }, ["--pi"], null, false), "pi");
  assert.equal(workspaceMode({ mode: "remote", serverUrl: firm }, ["--local"], null, true), "local");
  assert.equal(workspaceMode({ mode: "pi" }, ["--local"], null, false), "pi");
  assert.equal(workspaceMode({}, ["--pi"], null, true), "local");
  assert.equal(workspaceMode({}, ["--pi-preview"], null, true), "pi");
  assert.equal(workspaceMode({ mode: "local" }, ["--pi"], "http://localhost:3000", true), "remote");
});

test("only http(s) addresses of self-hosted servers are accepted, without trailing slashes", () => {
  assert.equal(selfHostedServerUrl(" https://mike.firm.example/ "), firm);
  assert.equal(selfHostedServerUrl("http://localhost:3000"), "http://localhost:3000");
  assert.equal(selfHostedServerUrl("https://notmikeoss.com"), "https://notmikeoss.com");
  for (const refused of [hosted, "https://mikeoss.com", "https://eu.app.mikeoss.com/x", "file:///etc", "mike.firm.example", "", null]) {
    assert.equal(selfHostedServerUrl(refused), null, String(refused));
  }
});
