// Older installations saved just a URL. Updating the shell should reopen
// that server with its existing login session.
function workspaceMode(settings, argv, serverOverride, fullWorkspaceAvailable) {
  if (serverOverride) return "remote";
  // The full build hosts the product's normal Assistant. Preview installations
  // can still reopen their separate local transcript through the explicit flag.
  if (argv.includes("--pi-preview")) return "pi";
  if (argv.includes("--pi")) return fullWorkspaceAvailable ? "local" : "pi";
  if (argv.includes("--local")) return "local";
  if (settings.mode === "pi") return fullWorkspaceAvailable ? "local" : "pi";
  if (settings.mode === "local" || settings.mode === "remote") return settings.mode;
  if (typeof settings.serverUrl === "string" && settings.serverUrl.trim()) return "remote";
  return "welcome";
}

module.exports = { workspaceMode };
