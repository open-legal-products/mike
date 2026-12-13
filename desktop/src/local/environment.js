// A downloaded local app must not silently pick up cloud credentials or
// reporting endpoints from the shell that launched it. Keep only OS settings
// needed by its bundled processes; all product configuration is explicit.
const common = ["HOME", "PATH", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "USER", "LOGNAME", "SYSTEMROOT"];
const windows = [...common, "SYSTEMDRIVE", "WINDIR", "COMSPEC", "PATHEXT", "USERNAME", "USERPROFILE",
  "HOMEDRIVE", "HOMEPATH", "PROGRAMFILES", "PROGRAMFILES(X86)", "APPDATA", "LOCALAPPDATA"];

function localEnvironment(overrides = {}, inherited = process.env, platform = process.platform) {
  const env = {};
  // Windows environment names are case insensitive (Path, SystemRoot, …).
  // Keep one spelling per key even when inherited is a plain object.
  const win = platform === "win32";
  for (const name of Object.keys(inherited)) {
    const key = win ? name.toUpperCase() : name;
    if ((win ? windows : common).includes(key) && typeof inherited[name] === "string") {
      env[key] = inherited[name];
    }
  }
  return {
    ...env,
    DOTENV_CONFIG_PATH: win ? "NUL" : "/dev/null",
    SENTRY_DISABLED: "true",
    NEXT_PUBLIC_SENTRY_DISABLED: "true",
    NEXT_TELEMETRY_DISABLED: "1",
    ...overrides,
  };
}

module.exports = { localEnvironment };
