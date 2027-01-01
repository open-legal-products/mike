const assert = require("node:assert/strict");
const test = require("node:test");
const { developmentServerUrl } = require("./workspace");

test("an http or https address is accepted, without its trailing slash", () => {
  assert.equal(developmentServerUrl("http://localhost:3000/"), "http://localhost:3000");
  assert.equal(developmentServerUrl("  https://mike.firm.example  "), "https://mike.firm.example");
});

test("anything else is no address at all", () => {
  for (const value of [undefined, null, "", "  ", "localhost:3000", "file:///etc/passwd", "javascript:alert(1)"]) {
    assert.equal(developmentServerUrl(value), null);
  }
});

test("a Mike-hosted server is never opened", () => {
  for (const value of ["https://mikeoss.com", "https://app.mikeoss.com/", "https://MikeOSS.com."]) {
    assert.equal(developmentServerUrl(value), null);
  }
  assert.equal(developmentServerUrl("https://notmikeoss.com"), "https://notmikeoss.com");
});
