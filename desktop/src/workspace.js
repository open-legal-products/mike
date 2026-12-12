// The native service bundle must match the Electron executable.
function supportsLocalStack(platform, arch) {
  return (platform === "darwin" && arch === "arm64") || (platform === "win32" && arch === "x64");
}

// Which workspace a launch opens. This app runs Mike on this computer, or
// connects to a Mike server that the person or their firm runs. It never opens
// a Mike-hosted server: saved settings that point at one are ignored, and the
// connection screen refuses one.
const MIKE_HOSTED_DOMAIN = "mikeoss.com";

// The address as the app stores it, or null when it is not an http(s)
// address of a self-hosted server.
function selfHostedServerUrl(value) {
  if (typeof value !== "string" || !URL.canParse(value.trim())) return null;
  const { protocol, hostname } = new URL(value.trim());
  if (protocol !== "http:" && protocol !== "https:") return null;
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (host === MIKE_HOSTED_DOMAIN || host.endsWith(`.${MIKE_HOSTED_DOMAIN}`)) return null;
  return value.trim().replace(/\/+$/, "");
}

// The full build opens the local workspace. A build without the bundled stack
// has nothing to open on this computer, so it shows the connection screen
// ("connect") until a server is saved. Older installations saved just a URL,
// and a saved self-hosted server reopens with its existing login session.
// Settings and flags left by the earlier standalone assistant (mode "pi",
// --pi, --pi-preview) count as no choice.
function workspaceMode(settings, argv, serverOverride, fullWorkspaceAvailable) {
  if (serverOverride) return "remote";
  const onThisComputer = fullWorkspaceAvailable ? "local" : "connect";
  if (argv.includes("--local")) return onThisComputer;
  const remote = settings.mode === "remote" || settings.mode === undefined;
  if (remote && selfHostedServerUrl(settings.serverUrl)) return "remote";
  return onThisComputer;
}

module.exports = { selfHostedServerUrl, supportsLocalStack, workspaceMode };
