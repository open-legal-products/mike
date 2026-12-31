const test = require("node:test");
const assert = require("node:assert/strict");
const { signInLocally, asksToSignIn, afterSignIn } = require("./account");

const ORIGIN = "http://localhost:42815";
const account = { origin: ORIGIN, email: "you@mike.local", password: "secret" };

function backend(answers) {
  const calls = [];
  const request = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? "GET", headers: init.headers, body: init.body });
    const path = url.slice(ORIGIN.length);
    return { status: answers[path] ?? 500 };
  };
  return { request, calls };
}

test("a session that is still good is left alone", async () => {
  const { request, calls } = backend({ "/api/auth/session": 200 });
  assert.equal(await signInLocally(request, account), "already");
  assert.deepEqual(calls.map((call) => call.url), [`${ORIGIN}/api/auth/session`]);
});

test("the first start makes the account, which signs it in", async () => {
  const { request, calls } = backend({ "/api/auth/session": 401, "/api/auth/setup": 201 });
  assert.equal(await signInLocally(request, account), "created");
  const setup = calls[1];
  assert.equal(setup.method, "POST");
  assert.equal(setup.headers.Origin, ORIGIN);
  assert.deepEqual(JSON.parse(setup.body), { email: "you@mike.local", password: "secret" });
});

test("every later start signs in to the account that is there", async () => {
  const { request, calls } = backend({ "/api/auth/session": 401, "/api/auth/setup": 409, "/api/auth/login": 200 });
  assert.equal(await signInLocally(request, account), "signed-in");
  assert.deepEqual(calls.map((call) => call.url.slice(ORIGIN.length)), ["/api/auth/session", "/api/auth/setup", "/api/auth/login"]);
});

test("a refusal is an error that names no credential", async () => {
  const refused = backend({ "/api/auth/session": 401, "/api/auth/setup": 409, "/api/auth/login": 401 });
  await assert.rejects(signInLocally(refused.request, account), (error) => {
    assert.match(error.message, /could not be opened \(401\)/);
    assert.doesNotMatch(error.message, /secret|you@mike/);
    return true;
  });
  const broken = backend({ "/api/auth/session": 401, "/api/auth/setup": 500 });
  await assert.rejects(signInLocally(broken.request, account), /could not be made \(500\)/);
});

test("pages that ask who you are are recognised, on the app's own origin only", () => {
  for (const path of ["/login", "/login?next=%2Fprojects", "/login/sso", "/signup", "/setup", "/verify-mfa", "/forgot-password"]) {
    assert.equal(asksToSignIn(`${ORIGIN}${path}`, ORIGIN), true, path);
  }
  for (const url of [`${ORIGIN}/`, `${ORIGIN}/assistant`, `${ORIGIN}/projects/login`, "https://example.com/login", "not a url"]) {
    assert.equal(asksToSignIn(url, ORIGIN), false, url);
  }
});

test("after signing in, the window goes where the page was heading, inside the app", () => {
  assert.equal(afterSignIn(`${ORIGIN}/login?next=%2Fprojects%2F7`, ORIGIN, "/assistant"), `${ORIGIN}/projects/7`);
  assert.equal(afterSignIn(`${ORIGIN}/login`, ORIGIN, "/assistant"), `${ORIGIN}/assistant`);
  assert.equal(afterSignIn(`${ORIGIN}/login?next=%2F%2Fevil.example`, ORIGIN, "/assistant"), `${ORIGIN}/assistant`);
  assert.equal(afterSignIn(`${ORIGIN}/login?next=https%3A%2F%2Fevil.example`, ORIGIN, "/assistant"), `${ORIGIN}/assistant`);
  assert.equal(afterSignIn(`${ORIGIN}/login?next=%2Flogin`, ORIGIN, "/assistant"), `${ORIGIN}/assistant`);
});
