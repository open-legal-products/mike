const assert = require("node:assert/strict");
const test = require("node:test");
const { workspaceMode } = require("./workspace");

test("a desktop upgrade reopens the user's workspace, including older server-only settings", () => {
  for (const mode of ["pi", "local", "remote"]) {
    assert.equal(workspaceMode({ mode }, [], null), mode);
  }
  assert.equal(workspaceMode({ serverUrl: "https://firm.example" }, [], null), "remote");
  assert.equal(workspaceMode({ bounds: { width: 1000 } }, [], null), "welcome");
});

test("explicit startup options override saved choices for this launch", () => {
  assert.equal(workspaceMode({ mode: "remote" }, ["--pi"], null), "pi");
  assert.equal(workspaceMode({ mode: "pi" }, ["--local"], null), "local");
  assert.equal(workspaceMode({ mode: "local" }, ["--pi"], "http://localhost:3000"), "remote");
});

test("the full Mac build opens the product for existing Pi users and the --pi launcher", () => {
  assert.equal(workspaceMode({}, [], null, true), "welcome");
  assert.equal(workspaceMode({ mode: "pi" }, [], null, true), "local");
  assert.equal(workspaceMode({}, ["--pi"], null, true), "local");
  assert.equal(workspaceMode({}, ["--pi-preview"], null, true), "pi");
  assert.equal(workspaceMode({ mode: "remote" }, [], null, true), "remote");
});
