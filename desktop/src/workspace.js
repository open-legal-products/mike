// Mike runs on this computer. For development and tests the window can be
// pointed at a web app that is already running instead (see main.js); this
// checks the address given for that.
const MIKE_HOSTED_DOMAIN = "mikeoss.com";

/**
 * The address as the app uses it, or null when it is not the http(s) address
 * of a web app to develop or test against. The desktop app never opens a
 * Mike-hosted server.
 */
function developmentServerUrl(value) {
  if (typeof value !== "string" || !URL.canParse(value.trim())) return null;
  const { protocol, hostname } = new URL(value.trim());
  if (protocol !== "http:" && protocol !== "https:") return null;
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (host === MIKE_HOSTED_DOMAIN || host.endsWith(`.${MIKE_HOSTED_DOMAIN}`)) return null;
  return value.trim().replace(/\/+$/, "");
}

module.exports = { developmentServerUrl };
