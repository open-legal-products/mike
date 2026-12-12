const test = require("node:test");
const assert = require("node:assert/strict");
const { localEnvironment } = require("./environment");

test("local services cannot inherit cloud keys, debug logging, or telemetry from the launcher", () => {
  const env = localEnvironment({ SUPABASE_SECRET_KEY: "per-install", API_BASE_URL: "http://localhost:42814" }, {
    HOME: "/Users/example", PATH: "/usr/bin", TMPDIR: "/tmp",
    OPENAI_API_KEY: "cloud-secret", SENTRY_DSN: "https://cloud.example",
    SUPABASE_SECRET_KEY: "cloud-db", OLLAMA_BASE_URL: "https://external.example",
    LOG_RAW_LLM_STREAM: "true", NODE_OPTIONS: "--require=/untrusted.js",
    HTTP_PROXY: "http://proxy.example", DOTENV_CONFIG_PATH: "/cloud/.env",
  });
  assert.equal(env.HOME, "/Users/example");
  assert.equal(env.SUPABASE_SECRET_KEY, "per-install");
  assert.equal(env.DOTENV_CONFIG_PATH, process.platform === "win32" ? "NUL" : "/dev/null");
  assert.equal(env.SENTRY_DISABLED, "true");
  assert.equal(env.NEXT_PUBLIC_SENTRY_DISABLED, "true");
  for (const key of ["OPENAI_API_KEY", "SENTRY_DSN", "OLLAMA_BASE_URL", "LOG_RAW_LLM_STREAM", "NODE_OPTIONS", "HTTP_PROXY"]) {
    assert.equal(env[key], undefined);
  }
});

test("Windows children receive system and profile paths but no launcher credentials", () => {
  const env = localEnvironment({ PGDATA: "C:\\Mike Data\\pg" }, {
    ComSpec: "C:\\Windows\\System32\\cmd.exe", SystemRoot: "C:\\Windows", Path: "C:\\Windows\\System32",
    UserProfile: "C:\\Users\\Local User", Temp: "C:\\Temp", AppData: "C:\\Data", LocalAppData: "C:\\Local",
    OpenAI_Api_Key: "blocked", Node_Options: "--require=bad.js", dotenv_config_path: "C:\\cloud\\.env",
    PGDATA: "D:\\other-install",
  }, "win32");
  assert.equal(env.COMSPEC, "C:\\Windows\\System32\\cmd.exe");
  assert.equal(env.SYSTEMROOT, "C:\\Windows");
  assert.equal(env.PATH, "C:\\Windows\\System32");
  assert.equal(env.USERPROFILE, "C:\\Users\\Local User");
  assert.equal(env.TEMP, "C:\\Temp");
  assert.equal(env.APPDATA, "C:\\Data");
  assert.equal(env.LOCALAPPDATA, "C:\\Local");
  assert.equal(env.PGDATA, "C:\\Mike Data\\pg");
  assert.equal(env.DOTENV_CONFIG_PATH, "NUL");
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.NODE_OPTIONS, undefined);
});
