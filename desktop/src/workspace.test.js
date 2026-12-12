const assert = require("node:assert/strict");
const test = require("node:test");
const { selfHostedServerUrl, supportsLocalStack, workspaceMode } = require("./workspace");

test("local services target Apple Silicon and Windows x64", () => {
  assert.equal(supportsLocalStack("darwin", "arm64"), true);
  assert.equal(supportsLocalStack("win32", "x64"), true);
  assert.equal(supportsLocalStack("darwin", "x64"), false);
  assert.equal(supportsLocalStack("win32", "arm64"), false);
  assert.equal(supportsLocalStack("linux", "x64"), false);
});

const hosted = "https://app.mikeoss.com";
const firm = "https://mike.firm.example";

test("a first launch opens this computer's workspace, or the connection screen without one", () => {
  for (const settings of [{}, { bounds: { width: 1000 } }]) {
    assert.equal(workspaceMode(settings, [], null, true), "local");
    assert.equal(workspaceMode(settings, [], null, false), "connect");
  }
});

test("each saved state from an earlier version opens the workspace the table promises", () => {
  const table = [
    [{ mode: "local" }, "local", "connect"],
    [{ mode: "local", serverUrl: firm }, "local", "connect"],
    [{ mode: "pi" }, "local", "connect"],
    [{ mode: "pi", serverUrl: firm }, "local", "connect"],
    [{ mode: "pi", serverUrl: hosted }, "local", "connect"],
    [{ mode: "remote", serverUrl: hosted }, "local", "connect"],
    [{ mode: "remote", serverUrl: `${hosted}/` }, "local", "connect"],
    [{ mode: "remote", serverUrl: "https://MikeOSS.com." }, "local", "connect"],
    [{ mode: "remote" }, "local", "connect"],
    [{ mode: "remote", serverUrl: firm }, "remote", "remote"],
    [{ mode: "remote", serverUrl: "http://localhost:3000" }, "remote", "remote"],
    [{ serverUrl: hosted }, "local", "connect"],
    [{ serverUrl: firm }, "remote", "remote"],
    [{ serverUrl: "  " }, "local", "connect"],
  ];
  for (const [settings, full, shellOnly] of table) {
    assert.equal(workspaceMode(settings, [], null, true), full, JSON.stringify(settings));
    assert.equal(workspaceMode(settings, [], null, false), shellOnly, JSON.stringify(settings));
  }
});

test("explicit startup options override saved choices for this launch", () => {
  assert.equal(workspaceMode({ mode: "remote", serverUrl: firm }, ["--local"], null, true), "local");
  assert.equal(workspaceMode({ mode: "remote", serverUrl: firm }, ["--local"], null, false), "connect");
  assert.equal(workspaceMode({ mode: "local" }, ["--local"], "http://localhost:3000", true), "remote");
  assert.equal(workspaceMode({}, [], "http://localhost:3000", false), "remote");
});

test("the earlier assistant's launch options are no choice at all", () => {
  for (const flag of ["--pi", "--pi-preview"]) {
    assert.equal(workspaceMode({}, [flag], null, true), "local");
    assert.equal(workspaceMode({}, [flag], null, false), "connect");
    assert.equal(workspaceMode({ mode: "remote", serverUrl: firm }, [flag], null, false), "remote");
  }
});

test("only http(s) addresses of self-hosted servers are accepted, without trailing slashes", () => {
  assert.equal(selfHostedServerUrl(" https://mike.firm.example/ "), firm);
  assert.equal(selfHostedServerUrl("http://localhost:3000"), "http://localhost:3000");
  assert.equal(selfHostedServerUrl("https://notmikeoss.com"), "https://notmikeoss.com");
  for (const refused of [hosted, "https://mikeoss.com", "https://eu.app.mikeoss.com/x", "file:///etc", "mike.firm.example", "", null]) {
    assert.equal(selfHostedServerUrl(refused), null, String(refused));
  }
});
