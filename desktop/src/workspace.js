// Older installations saved just a URL. Updating the shell should reopen
// that server with its existing login session.
function workspaceMode(settings, argv, serverOverride) {
  if (serverOverride) return "remote";
  if (argv.includes("--pi")) return "pi";
  if (argv.includes("--local")) return "local";
  if (["pi", "local", "remote"].includes(settings.mode)) return settings.mode;
  if (typeof settings.serverUrl === "string" && settings.serverUrl.trim()) return "remote";
  return "welcome";
}

module.exports = { workspaceMode };
