// Which workspace a launch opens. This app runs Mike on this computer, or
// connects to a Mike server that the person or their firm runs. It never opens
// a Mike-hosted server: saved settings that point at one fall back to this
// computer, and the connection screen refuses one.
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

// The full build opens the local workspace; a build without the bundled stack
// opens the desktop assistant. Older installations saved just a URL, and a
// saved self-hosted server reopens with its existing login session.
function workspaceMode(settings, argv, serverOverride, fullWorkspaceAvailable) {
  if (serverOverride) return "remote";
  // Preview installations can still reopen their separate local transcript
  // through the explicit flag.
  if (argv.includes("--pi-preview")) return "pi";
  const onThisComputer = fullWorkspaceAvailable ? "local" : "pi";
  if (argv.includes("--pi") || argv.includes("--local")) return onThisComputer;
  const remote = settings.mode === "remote" || settings.mode === undefined;
  if (remote && selfHostedServerUrl(settings.serverUrl)) return "remote";
  return onThisComputer;
}

module.exports = { selfHostedServerUrl, workspaceMode };
