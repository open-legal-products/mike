const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const { localEnvironment } = require("./environment");

test("local services cannot inherit cloud keys, debug logging, or telemetry from the launcher", () => {
  const env = localEnvironment({ AUTH_SESSION_SECRET: "per-install", API_BASE_URL: "http://localhost:42814" }, {
    HOME: "/Users/example", PATH: "/usr/bin", TMPDIR: "/tmp",
    OPENAI_API_KEY: "cloud-secret", SENTRY_DSN: "https://cloud.example",
    AUTH_SESSION_SECRET: "cloud-session", MIKE_DATABASE_URL: "postgres://cloud.example/mike",
    OLLAMA_BASE_URL: "https://external.example",
    LOG_RAW_LLM_STREAM: "true", NODE_OPTIONS: "--require=/untrusted.js",
    HTTP_PROXY: "http://proxy.example", DOTENV_CONFIG_PATH: "/cloud/.env",
  });
  assert.equal(env.HOME, "/Users/example");
  assert.equal(env.AUTH_SESSION_SECRET, "per-install");
  assert.equal(env.DOTENV_CONFIG_PATH, os.devNull);
  assert.equal(env.SENTRY_DISABLED, "true");
  assert.equal(env.NEXT_PUBLIC_SENTRY_DISABLED, "true");
  for (const key of ["OPENAI_API_KEY", "SENTRY_DSN", "MIKE_DATABASE_URL", "OLLAMA_BASE_URL", "LOG_RAW_LLM_STREAM", "NODE_OPTIONS", "HTTP_PROXY"]) {
    assert.equal(env[key], undefined);
  }
});

test("Windows system folders reach the services as Windows spells them", () => {
  const env = localEnvironment({}, {
    Path: "C:\\Windows\\system32", SystemRoot: "C:\\Windows", USERPROFILE: "C:\\Users\\example",
    LOCALAPPDATA: "C:\\Users\\example\\AppData\\Local", "ProgramFiles(x86)": "C:\\Program Files (x86)",
    OPENAI_API_KEY: "cloud-secret",
  });
  assert.equal(env.Path, "C:\\Windows\\system32");
  assert.equal(env.SystemRoot, "C:\\Windows");
  assert.equal(env.USERPROFILE, "C:\\Users\\example");
  assert.equal(env["ProgramFiles(x86)"], "C:\\Program Files (x86)");
  assert.equal(env.OPENAI_API_KEY, undefined);
});
