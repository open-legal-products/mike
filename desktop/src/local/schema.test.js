const test = require("node:test");
const assert = require("node:assert/strict");
const { pgExec, pgExecFile } = require("./schema");

// The message names the step; the database's own error, with its code and
// where it was thrown, is what tells why.
test("a failed step keeps the error that caused it", async () => {
  const original = Object.assign(new Error("syntax error at or near \"selec\""), { code: "42601" });
  const withPg = async () => {
    throw original;
  };
  for (const run of [pgExec, pgExecFile]) {
    await assert.rejects(run(withPg, "selec 1", "schema.sql"), (error) => {
      assert.match(error.message, /^schema\.sql failed: syntax error/);
      assert.equal(error.cause, original);
      assert.equal(error.cause.code, "42601");
      return true;
    });
  }
});
