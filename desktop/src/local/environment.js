const os = require("os");

// What the operating system itself needs a child process to have. Windows
// programs fail in odd ways without their system folders.
const SYSTEM_KEYS = [
  "HOME", "PATH", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "USER", "LOGNAME",
  "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "PATHEXT", "USERPROFILE", "USERNAME",
  "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "PROGRAMFILES",
  "PROGRAMFILES(X86)", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE",
];

// A downloaded local app must not silently pick up cloud credentials or
// reporting endpoints from the shell that launched it. Keep only OS settings
// needed by its bundled processes; all product configuration is explicit.
function localEnvironment(overrides = {}, inherited = process.env) {
  const env = {};
  // Windows spells these in mixed case (Path, SystemRoot); a child looks
  // them up without regard to case, so they are passed on as written.
  for (const [key, value] of Object.entries(inherited)) {
    if (typeof value === "string" && SYSTEM_KEYS.includes(key.toUpperCase())) env[key] = value;
  }
  return {
    ...env,
    // No env file: the backend loads backend/.env unless told where else.
    DOTENV_CONFIG_PATH: os.devNull,
    SENTRY_DISABLED: "true",
    NEXT_PUBLIC_SENTRY_DISABLED: "true",
    NEXT_TELEMETRY_DISABLED: "1",
    ...overrides,
  };
}

module.exports = { localEnvironment };
