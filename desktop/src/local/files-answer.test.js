const test = require("node:test");
const assert = require("node:assert/strict");

const { readAnswer, placeIn } = require("./files-answer");

const response = (status, json) => ({ ok: status >= 200 && status < 300, status, json });

test("a success that was read whole is the answer", async () => {
  const answer = await readAnswer(response(200, async () => ({ path: "/Mike/Library/Lease.pdf", current: true })));
  assert.deepEqual(answer, { ok: true, status: 200, body: { path: "/Mike/Library/Lease.pdf", current: true } });
});

// The page deletes the record once the shell says the file is dealt with.
test("a success whose body could not be read is no answer, and says so", async () => {
  const said = [];
  const answer = await readAnswer(
    response(200, async () => {
      throw new Error("cut off");
    }),
    { log: (...line) => said.push(line) },
  );
  assert.deepEqual(answer, { ok: false, status: 200, body: null });
  assert.equal(said.length, 1);
  assert.match(said[0][0], /could not read the backend's answer/);
});

test("a success that is not an object is no answer", async () => {
  for (const body of [null, "ok", 3, ["/Mike/Library"]]) {
    const answer = await readAnswer(response(200, async () => body));
    assert.deepEqual(answer, { ok: false, status: 200, body: null });
  }
});

test("a refusal keeps what it said, and one that said nothing is not reported", async () => {
  const said = [];
  const refused = await readAnswer(response(409, async () => ({ ok: false, reason: "not_empty" })));
  assert.deepEqual(refused, { ok: false, status: 409, body: { ok: false, reason: "not_empty" } });
  const silent = await readAnswer(
    response(404, async () => {
      throw new Error("no body");
    }),
    { log: (...line) => said.push(line) },
  );
  assert.deepEqual(silent, { ok: false, status: 404, body: null });
  assert.deepEqual(said, []);
});

test("a place is known when the answer names it, or says there is none", () => {
  assert.deepEqual(placeIn({ ok: true, body: { path: "/Mike/Library/Lease.pdf" } }, "path"), {
    known: true,
    at: "/Mike/Library/Lease.pdf",
  });
  assert.deepEqual(placeIn({ ok: true, body: { path: null } }, "path"), { known: true, at: null });
});

test("a place is not known from an answer that does not say", () => {
  const unknown = { known: false, at: null };
  assert.deepEqual(placeIn({ ok: true, body: {} }, "path"), unknown);
  assert.deepEqual(placeIn({ ok: true, body: { path: 7 } }, "path"), unknown);
  assert.deepEqual(placeIn({ ok: true, body: { path: "" } }, "path"), unknown);
  assert.deepEqual(placeIn({ ok: false, body: { path: "/Mike/Library/Lease.pdf" } }, "path"), unknown);
  assert.deepEqual(placeIn({ ok: false, body: null }, "path"), unknown);
  assert.deepEqual(placeIn(undefined, "path"), unknown);
});
