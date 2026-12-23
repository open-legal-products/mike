// The bundled Compose Auth stack must not let a mailed code be guessed
// (MIK-347, MIK-348), let anyone but the backend create an account
// (MIK-349), or let anyone ask Auth for mail except through the backend.
// These are configuration, so the test reads the files Compose and nginx
// load.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

const repoRoot = path.resolve(__dirname, "../../..");
const compose = parseYaml(readFileSync(path.join(repoRoot, "docker-compose.yml"), "utf8")) as {
  services: Record<string, { environment?: Record<string, string> | string[]; ports?: string[] }>;
};
const gateway = readFileSync(path.join(repoRoot, "supabase/gateway.conf"), "utf8")
  .split("\n")
  .filter((line) => !line.trim().startsWith("#"))
  .join("\n");

function env(service: string): Record<string, string> {
  const raw = compose.services[service].environment ?? {};
  if (!Array.isArray(raw)) return raw;
  return Object.fromEntries(raw.map((entry) => {
    const at = entry.indexOf("=");
    return [entry.slice(0, at), entry.slice(at + 1)];
  }));
}

/** The default Compose substitutes for `${NAME:-default}`, or the literal. */
function effective(value: string): string {
  return value.match(/^\$\{[A-Z0-9_]+:-(.*)\}$/)?.[1] ?? value;
}

/** The body of each `server { … }` block, keyed by its listen port. */
function servers(): Map<string, string> {
  const result = new Map<string, string>();
  let at = 0;
  while ((at = gateway.indexOf("server {", at)) !== -1) {
    let depth = 0;
    let end = at;
    for (; end < gateway.length; end += 1) {
      if (gateway[end] === "{") depth += 1;
      if (gateway[end] === "}" && --depth === 0) break;
    }
    const body = gateway.slice(at, end + 1);
    result.set(body.match(/listen\s+(\d+);/)![1], body);
    at = end;
  }
  return result;
}

describe("bundled Auth configuration", () => {
  const auth = env("auth");

  it("mails the longest code GoTrue accepts, valid for minutes rather than a day", () => {
    expect(auth.GOTRUE_MAILER_OTP_LENGTH).toBe("10");
    expect(Number(effective(auth.GOTRUE_MAILER_OTP_EXP))).toBeGreaterThan(0);
    expect(Number(effective(auth.GOTRUE_MAILER_OTP_EXP))).toBeLessThanOrEqual(600);
  });

  it("turns on GoTrue's per-client limits with a header only the gateway writes", () => {
    const header = auth.GOTRUE_RATE_LIMIT_HEADER;
    expect(header).toBe("X-Mike-Client-IP");
    expect(Number(auth.GOTRUE_RATE_LIMIT_VERIFY)).toBeGreaterThan(0);
    expect(Number(auth.GOTRUE_RATE_LIMIT_TOKEN_REFRESH)).toBeGreaterThan(0);
    const publicServer = servers().get("8000")!;
    // proxy_set_header replaces the client's own value; it is never appended.
    expect(publicServer).toContain(`proxy_set_header ${header} $remote_addr;`);
    expect(publicServer).not.toMatch(new RegExp(`proxy_set_header ${header} .*\\$(http_|proxy_add_x_forwarded_for)`, "i"));
  });

  it("keeps mail confirmation on by default", () => {
    expect(effective(auth.GOTRUE_MAILER_AUTOCONFIRM)).toBe("false");
  });

  it("sets Auth's hourly mail budget explicitly, as an overridable plain number", () => {
    // A bare number is GoTrue's hourly fixed window ("N/duration" would be a
    // token bucket refilling one message per duration).
    expect(auth.GOTRUE_RATE_LIMIT_EMAIL_SENT).toBe("${GOTRUE_RATE_LIMIT_EMAIL_SENT:-100}");
    const envExample = readFileSync(path.join(repoRoot, ".env.example"), "utf8");
    expect(envExample).toMatch(/^GOTRUE_RATE_LIMIT_EMAIL_SENT=$/m);
  });
});

describe("supabase/gateway.conf", () => {
  const all = servers();
  const publicServer = all.get("8000")!;
  const internalServer = all.get("8001")!;

  it("limits /verify per client on the public listener", () => {
    expect(gateway).toMatch(/limit_req_zone\s+\$\S+\s+zone=mike_auth_verify:\S+\s+rate=\d+r\/m;/);
    expect(publicServer).toMatch(/limit_req zone=mike_auth_verify\s/);
    expect(gateway).toMatch(/~\^\/auth\/v1\/[^\n]*verify[^\n]*\$binary_remote_addr;/);
    expect(gateway).toContain("limit_req_status 429;");
  });

  it("sends every /verify request on the public listener through the backoff handler", () => {
    // The handler's behaviour is covered in authVerifyBackoff.test.ts; this
    // is the wiring nginx needs to run it for links and typed codes alike.
    const block = publicServer.match(/location ~ \^\/auth\/v1\/verify\/\*\$ \{[\s\S]*?\n    \}/)?.[0] ?? "";
    expect(block).toContain("js_content mike_verify.verify;");
    expect(block).toMatch(/limit_req zone=mike_auth_verify\s/);
    expect(block).not.toContain("proxy_pass");
    // Bodies larger than the in-memory buffer would reach the handler unread.
    const size = (name: string) => block.match(new RegExp(`${name} (\\S+);`))?.[1];
    expect(size("client_max_body_size")).toBe(size("client_body_buffer_size"));

    // Attempts the handler lets through go to Auth from a location nothing
    // outside nginx can request, carrying the gateway's own client address.
    const upstream = publicServer.match(/location = \/_mike_auth_verify \{[\s\S]*?\n    \}/)?.[0] ?? "";
    expect(upstream).toMatch(/^\s*internal;$/m);
    expect(upstream).toContain("proxy_set_header X-Mike-Client-IP $remote_addr;");
    expect(upstream).toContain("proxy_pass http://$auth_upstream/verify$is_args$args;");

    // No other public location forwards a path that Auth would route to
    // /verify: the others send Auth a name from the allowlist, or a path
    // under admin/.
    expect(publicServer.match(/proxy_pass http:\/\/\$auth_upstream[^;]*;/g)).toEqual([
      "proxy_pass http://$auth_upstream/verify$is_args$args;",
      "proxy_pass http://$auth_upstream/$mike_auth_public$is_args$args;",
      "proxy_pass http://$auth_upstream/$mike_auth_admin$is_args$args;",
    ]);
    // The internal listener is the backend's; its attempts are its own.
    expect(internalServer).not.toContain("js_content");
  });

  it("keeps the backoff state in one dictionary for all workers, with the documented numbers", () => {
    expect(gateway).toContain("js_import mike_verify from /etc/nginx/njs/verify_backoff.js;");
    const zone = gateway.match(/js_shared_dict_zone zone=mike_verify:\S+ ([^;]+);/)?.[1] ?? "";
    expect(zone.split(/\s+/).sort()).toEqual(["evict", "timeout=1h", "type=number"]);
    const setting = (name: string) => Number(gateway.match(new RegExp(`js_var \\$mike_verify_${name}\\s+(\\d+);`))?.[1]);
    expect(setting("free_failures")).toBe(5);
    expect(setting("base_wait_seconds")).toBe(30);
    expect(setting("max_wait_seconds")).toBe(300);
    expect(setting("quiet_seconds")).toBe(3600);
    // The longest wait must end while a mailed link is still valid, or its
    // owner's link can expire during the wait.
    expect(setting("max_wait_seconds")).toBeLessThan(
      Number(effective(env("auth").GOTRUE_MAILER_OTP_EXP)),
    );
    // A record must outlive its own longest wait, or it never grows.
    expect(setting("quiet_seconds")).toBeGreaterThanOrEqual(2 * setting("max_wait_seconds"));
  });

  // The public listener serves a named set of Auth paths and nothing else.
  // It used to proxy all of /auth/v1/ and refuse a list of paths, and each
  // path that list had not thought of was a way past a limit the backend
  // keeps per account or per mailbox: sign-up, the mail endpoints, the
  // second-factor check, then the password grant on /token.
  describe("public Auth allowlist", () => {
    type Location = { modifier: string; pattern: string; body: string };

    /** The public server's top-level `location` blocks, in file order. */
    function locations(): Location[] {
      const found: Location[] = [];
      const header = /\n    location\s+(?:(=|~\*|~|\^~)\s+)?(\S+)\s+\{/g;
      for (let match = header.exec(publicServer); match; match = header.exec(publicServer)) {
        let depth = 0;
        let end = match.index + match[0].length - 1;
        for (; end < publicServer.length; end += 1) {
          if (publicServer[end] === "{") depth += 1;
          if (publicServer[end] === "}" && --depth === 0) break;
        }
        found.push({ modifier: match[1] ?? "", pattern: match[2], body: publicServer.slice(match.index, end + 1) });
        header.lastIndex = end;
      }
      return found;
    }

    /**
     * The location nginx picks for an already normalised path: an exact
     * match, else the first matching regex in file order, else the longest
     * matching prefix. (No prefix here uses `^~`, checked below.)
     */
    function pick(uri: string): Location | undefined {
      const all = locations();
      const exact = all.find((l) => l.modifier === "=" && l.pattern === uri);
      if (exact) return exact;
      const regex = all.find((l) => l.modifier === "~" && new RegExp(l.pattern).test(uri));
      if (regex) return regex;
      return all
        .filter((l) => l.modifier === "" && uri.startsWith(l.pattern))
        .sort((a, b) => b.pattern.length - a.pattern.length)[0];
    }

    /** Whether a request for this path can reach Auth from outside. */
    function reachesAuth(uri: string): boolean {
      const location = pick(uri);
      if (!location || /^\s*internal;$/m.test(location.body)) return false;
      return /proxy_pass|js_content/.test(location.body);
    }

    const SERVED = [
      // Links Auth mails, through the backoff handler.
      "/auth/v1/verify",
      // Google sign-in: GoTrueClient builds `<url>/authorize` for
      // startGoogleOAuth (auth.service.ts), and Google returns to
      // GOTRUE_EXTERNAL_GOOGLE_REDIRECT_URI (docker-compose.yml).
      "/auth/v1/authorize",
      "/auth/v1/callback",
      // SAML: GoTrue appends these to GOTRUE_SAML_EXTERNAL_URL
      // (docs/deployment.md, "Configure GoTrue").
      "/auth/v1/sso/saml/acs",
      "/auth/v1/sso/saml/metadata",
      // The admin API, which needs the service-role key on every request:
      // operators' scripts and e2e/users.ts call it at the public URL, as
      // they could before the allowlist.
      "/auth/v1/admin/users",
      "/auth/v1/admin/users/11111111-1111-4111-8111-111111111111",
      "/auth/v1/admin/sso/providers",
      "/auth/v1/admin/generate_link",
      // Custom provider identifiers carry a colon.
      "/auth/v1/admin/custom-providers/custom:acme",
      // With a trailing slash, which Auth's router accepts too.
      "/auth/v1/admin/users/",
      "/auth/v1/admin/sso/providers/",
      // auth.admin.inviteUserByEmail(): admin credentials, outside admin/.
      "/auth/v1/invite",
    ];

    it("names every Auth path it serves, anchored at both ends", () => {
      const auth = locations().filter((l) => l.pattern.includes("/auth/v1/"));
      expect(auth.map((l) => `${l.modifier} ${l.pattern}`.trim())).toEqual([
        "~ ^/auth/v1/verify/*$",
        "~ ^/auth/v1/(?<mike_auth_public>authorize|callback|sso/saml/acs|sso/saml/metadata)$",
        "~ ^/auth/v1/(?<mike_auth_admin>invite|admin(?:/[A-Za-z0-9_:-]+)+)/?$",
        "/auth/v1/",
      ]);
      // Case-insensitive or prefix-priority matching would change which
      // location wins; pick() above does not model them.
      expect(locations().some((l) => l.modifier === "~*" || l.modifier === "^~")).toBe(false);
      for (const uri of SERVED) expect(reachesAuth(uri), uri).toBe(true);
    });

    it("answers 404 for the rest of /auth/v1/ without proxying it", () => {
      const rest = locations().find((l) => l.modifier === "" && l.pattern === "/auth/v1/")!;
      expect(rest.body.replace(/\s+/g, " ").trim()).toBe("location /auth/v1/ { return 404; }");
    });

    it("sends Auth the allowlisted name, not the path as requested", () => {
      const allow = locations().find((l) => l.pattern.includes("mike_auth_public"))!;
      expect(allow.body).toContain("proxy_pass http://$auth_upstream/$mike_auth_public$is_args$args;");
      expect(allow.body).not.toMatch(/rewrite|\$uri|\$request_uri/);
      expect(allow.body).toContain("proxy_set_header X-Mike-Client-IP $remote_addr;");
      const admin = locations().find((l) => l.pattern.includes("mike_auth_admin"))!;
      expect(admin.body).toContain("proxy_pass http://$auth_upstream/$mike_auth_admin$is_args$args;");
      expect(admin.body).not.toMatch(/rewrite|\$uri|\$request_uri/);
    });

    it.each([
      // Password, refresh and PKCE grants: the backend's, over 8001.
      "/auth/v1/token",
      "/auth/v1/token/",
      "/auth/v1/signup",
      "/auth/v1/otp",
      "/auth/v1/recover",
      "/auth/v1/magiclink",
      "/auth/v1/resend",
      "/auth/v1/user",
      "/auth/v1/logout",
      "/auth/v1/reauthenticate",
      "/auth/v1/settings",
      "/auth/v1/sso",
      "/auth/v1/factors",
      "/auth/v1/factors/11111111-1111-4111-8111-111111111111/verify",
      "/auth/v1/factors/11111111-1111-4111-8111-111111111111/challenge",
      "/auth/v1/",
      // Only paths under admin/, in plain segments.
      "/auth/v1/admin",
      "/auth/v1/admin/",
      "/auth/v1/administrator/token",
      "/auth/v1/admin/users//",
      "/auth/v1/invite/x",
      "/auth/v1/inviteuser",
      "/auth/v1/admin/x.y",
      "/auth/v1/admin/users?x",
      "/auth/v1/admin/users%2f..%2f..%2ftoken",
      // Near misses of the allowlist.
      "/auth/v1/authorize/",
      "/auth/v1/callback/token",
      "/auth/v1/sso/saml/acs/token",
      "/auth/v1/sso/saml",
      "/auth/v1/Authorize",
      "/auth/v1/verify/token",
      "/auth/v1/user/identities/authorize",
      "/auth/v1/x/../token",
      "/_mike_auth_verify",
    ])("does not let %s reach Auth on the public listener", (uri) => {
      expect(reachesAuth(uri)).toBe(false);
    });

    it("has no token limit left to suggest /token is served", () => {
      expect(gateway).not.toMatch(/mike_auth_token|mike_token_key/);
      expect(publicServer).not.toMatch(/\/auth\/v1\/[^\n]*token/);
    });

    it("leaves the internal listener serving all of Auth for the backend", () => {
      expect(internalServer).not.toMatch(/return 404/);
      expect(internalServer).toMatch(/location \/auth\/v1\/ \{[^}]*proxy_pass http:\/\/\$auth_upstream;/);
    });
  });
});

describe("Compose wiring", () => {
  it("publishes only the public listener", () => {
    const ports = compose.services.gateway.ports ?? [];
    expect(ports.some((port) => port.endsWith(":8000"))).toBe(true);
    expect(ports.some((port) => port.includes("8001"))).toBe(false);
  });

  // Like the database, storage and Redis ports: reachable from this machine
  // (and a reverse proxy on it), not from the network, unless the operator
  // sets GATEWAY_BIND_ADDRESS.
  it("binds the public listener to loopback by default", () => {
    const ports = compose.services.gateway.ports ?? [];
    expect(ports).toEqual(["${GATEWAY_BIND_ADDRESS:-127.0.0.1}:${GATEWAY_PORT:-54321}:8000"]);
  });

  it("gives the gateway the njs module and the handler file its configuration imports", () => {
    const service = compose.services.gateway as { image?: string; command?: string[]; volumes?: string[] };
    expect(service.command?.join(" ")).toContain("load_module modules/ngx_http_js_module.so;");
    expect(service.command?.join(" ")).toContain("daemon off;");
    expect(service.volumes).toContain("./supabase/verify_backoff.js:/etc/nginx/njs/verify_backoff.js:ro");
    // A floating `nginx:alpine` already on the host may predate the njs
    // features gateway.conf uses; nginx would then refuse to start.
    expect(service.image).toMatch(/^nginx:\d+\.\d+(\.\d+)?-alpine$/);
  });

  it("points every backend consumer at the internal listener", () => {
    for (const service of ["backend", "skill-sync"]) {
      expect(env(service).SUPABASE_URL).toBe("http://gateway:8001");
    }
  });

  // nginx reads gateway.conf and verify_backoff.js once, at start, and
  // `docker compose up -d` recreates a container only when its definition
  // changed. A fix to either file would otherwise not reach a deployment
  // that upgrades the usual way: the old gateway would keep running on the
  // old rules. The label is part of the definition, so a new value forces
  // the recreation. To update it after editing either file:
  //   cat supabase/gateway.conf supabase/verify_backoff.js | shasum -a 256 | cut -c1-16
  it("recreates the gateway whenever its configuration files change", () => {
    const digest = createHash("sha256")
      .update(readFileSync(path.join(repoRoot, "supabase/gateway.conf")))
      .update(readFileSync(path.join(repoRoot, "supabase/verify_backoff.js")))
      .digest("hex")
      .slice(0, 16);
    const labels = (compose.services.gateway as { labels?: Record<string, string> }).labels ?? {};
    expect(labels["mike.gateway-config"]).toBe(digest);
  });

  // The backend builds the Google start URL a browser follows. gateway:8001
  // resolves only inside the Compose network, so the backend is also told
  // where browsers reach Auth, the same address Auth itself is given.
  it("tells the backend where browsers reach Auth", () => {
    expect(env("backend").SUPABASE_PUBLIC_URL).toBe("${SUPABASE_PUBLIC_URL:-http://localhost:54321}");
    expect(env("auth").API_EXTERNAL_URL).toBe("${SUPABASE_PUBLIC_URL:-http://localhost:54321}");
  });
});
