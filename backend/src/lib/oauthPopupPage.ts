// The page an OAuth sign-in popup ends on, for every sign-in Mike starts
// (connectors, Google, remote A2A agents), and the public URLs the flows are
// built from.
import { configuredApiPublicUrl } from "./runtimeConfig";

/** Where the backend is reached from outside, for OAuth redirect URIs. */
export function backendPublicUrl(req: { protocol: string; get(name: string): string | undefined }): string {
    const configured = configuredApiPublicUrl();
    if (configured) return configured;
    if (process.env.NODE_ENV === "production") {
        throw new Error("API_PUBLIC_URL is required for connector OAuth");
    }
    const host = req.get("host");
    if (!host) throw new Error("Request host is required for connector OAuth");
    return new URL(`${req.protocol}://${host}`).origin;
}

export function frontendUrl(path = "/settings/connectors"): string {
    const base = (process.env.FRONTEND_URL ?? "http://localhost:3000").replace(/\/+$/, "");
    return `${base}${path}`;
}

/**
 * The result page: it posts `{ type: messageType, success, ...ids, detail }`
 * to the web app that opened it, closes itself, and on success sends a
 * popup that stayed open (no opener) to `returnPath` in the web app.
 */
export function oauthPopupHtml(
    args: {
        messageType: string;
        success: boolean;
        detail?: string;
        /** Identifies what was signed in to, for the opener to match. */
        ids?: Record<string, string>;
        returnPath?: string;
        title?: string;
    },
    nonce: string,
): string {
    const targetUrl = frontendUrl(args.returnPath);
    const targetOrigin = new URL(targetUrl).origin;
    // `detail` can carry the attacker-controllable ?error= query value into
    // this inline script. JSON.stringify does not escape "<", so a payload of
    // "</script><script>…" would break out of the script element; escaping
    // "<" as its \u003c form keeps the string inside the JS literal. The CSP
    // nonce is the primary defense, but the popup keeps a live window.opener
    // (COOP is relaxed on these routes), so this is the belt to that
    // suspenders.
    const message = JSON.stringify({
        type: args.messageType,
        success: args.success,
        ...(args.ids ?? {}),
        ...(args.detail !== undefined ? { detail: args.detail } : {}),
    }).replace(/</g, "\\u003c");
    return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${args.title ?? "MCP authorization"}</title>
    <style>
      body { margin: 0; min-height: 100vh; display: grid; place-items: center; font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #111827; background: #f9fafb; }
      main { max-width: 360px; padding: 24px; text-align: center; }
      p { color: #6b7280; }
    </style>
  </head>
  <body>
    <main>
      <h1>${args.success ? "Authorization complete" : "Authorization failed"}</h1>
      <p>${args.success ? "You can return to Mike." : "Return to Mike and try connecting again."}</p>
    </main>
    <script nonce="${nonce}">
      const message = ${message};
      const targetUrl = ${JSON.stringify(targetUrl)};
      if (window.opener && !window.opener.closed) {
        window.opener.postMessage(message, ${JSON.stringify(targetOrigin)});
      }
      setTimeout(() => window.close(), ${args.success ? 600 : 2500});
      ${args.success ? "setTimeout(() => window.location.assign(targetUrl), 1000);" : ""}
    </script>
  </body>
</html>`;
}

export function oauthPopupHeaders(nonce: string): Record<string, string> {
    return {
        "Content-Security-Policy": [
            "default-src 'none'",
            `script-src 'nonce-${nonce}'`,
            "style-src 'unsafe-inline'",
            "base-uri 'none'",
            "form-action 'none'",
            "frame-ancestors 'none'",
        ].join("; "),
        // The whole popup hand-off hinges on window.opener surviving until
        // this page has posted its result back to the app. Helmet's default
        // Cross-Origin-Opener-Policy of same-origin would move this document
        // into a fresh browsing-context group the moment the popup arrives
        // here from the (cross-origin) consent page — severing window.opener
        // and silently breaking the flow in every browser. These routes opt
        // out; the strict CSP above still leaves the page unable to do
        // anything beyond its inline postMessage script.
        "Cross-Origin-Opener-Policy": "unsafe-none",
    };
}
