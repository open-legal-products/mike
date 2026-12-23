// The bundled Compose Auth stack must not let a mailed code be guessed
// (MIK-347, MIK-348), let anyone but the backend create an account
// (MIK-349), or let anyone ask Auth for mail except through the backend.
// These are configuration, so the test reads the files Compose and nginx
// load.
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

  it("limits verify and token Auth endpoints per client on the public listener", () => {
    for (const [zone, paths] of [
      ["mike_auth_verify", ["verify"]],
      ["mike_auth_token", ["token"]],
    ] as const) {
      expect(gateway).toMatch(new RegExp(`limit_req_zone\\s+\\$\\S+\\s+zone=${zone}:\\S+\\s+rate=\\d+r/m;`));
      expect(publicServer).toMatch(new RegExp(`limit_req zone=${zone}\\s`));
      for (const name of paths) expect(gateway).toMatch(new RegExp(`~\\^/auth/v1/[^\\n]*${name}[^\\n]*\\$binary_remote_addr;`));
    }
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
    // /verify: the general one takes the path as nginx normalised it, which
    // is what the regex above matched first.
    expect(publicServer.match(/proxy_pass http:\/\/\$auth_upstream[^;]*;/g)).toEqual([
      "proxy_pass http://$auth_upstream/verify$is_args$args;",
      "proxy_pass http://$auth_upstream;",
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

  it("refuses GoTrue's own sign-up and mail-sending endpoints publicly; mail goes through the backend", () => {
    const refused = publicServer.match(/if \(\$mike_auth_path ~ \^\/auth\/v1\/\(([a-z|]+)\)\/\*\$\) \{\s*return 404;/);
    expect(refused?.[1].split("|").sort()).toEqual(["magiclink", "otp", "recover", "resend", "signup"]);
    // The backend's own sign-up and password reset use the internal listener.
    expect(internalServer).not.toMatch(/return 404/);
  });

  it("refuses a direct second-factor check publicly; wrong codes are counted per user in the backend", () => {
    const refused = publicServer.match(/if \(\$mike_auth_path ~ (\S+)\) \{\s*return 404;/g) ?? [];
    expect(refused.map((rule) => rule.match(/~ (\S+)\)/)![1])).toContain("^/auth/v1/factors/[^/]+/verify/*$");
    const pattern = /^\/auth\/v1\/factors\/[^/]+\/verify\/*$/;
    expect(pattern.test("/auth/v1/factors/11111111-1111-4111-8111-111111111111/verify")).toBe(true);
    expect(pattern.test("/auth/v1/factors/11111111-1111-4111-8111-111111111111/challenge")).toBe(false);
    expect(pattern.test("/auth/v1/verify")).toBe(false);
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
});
