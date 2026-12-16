// Low-resource / weak-GPU mode helpers for Mike desktop.
// On Windows laptops with small integrated GPUs (e.g. 128 MB Intel UHD VRAM),
// disabling Chromium's GPU process and capping renderer processes keeps the
// app responsive, avoids GPU memory pressure, and cuts idle RAM/CPU usage.

function parseEnvFlag(value) {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === "1" || normalized === "true") return true;
  if (normalized === "0" || normalized === "false") return false;
  return null;
}

function shouldUseLowResourceMode({
  platform = process.platform,
  argv = process.argv,
  env = process.env,
  settings = {},
} = {}) {
  if (argv.includes("--no-low-resource")) return false;
  if (argv.includes("--low-resource")) return true;

  const envFlag = parseEnvFlag(env?.MIKE_LOW_RESOURCE);
  if (envFlag !== null) return envFlag;

  if (typeof settings?.lowResourceMode === "boolean") {
    return settings.lowResourceMode;
  }

  return platform === "win32";
}

function applyLowResourceFlags(app) {
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch("disable-gpu-compositing");
  app.commandLine.appendSwitch("renderer-process-limit", "2");
  app.commandLine.appendSwitch("js-flags", "--max-old-space-size=512");
}

module.exports = {
  shouldUseLowResourceMode,
  applyLowResourceFlags,
};
