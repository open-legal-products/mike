// The two parts of scripts/pg-direct-stack.sh that are awkward in bash:
//
//   node pg-direct-stack.mjs secrets   print a new set of secrets as KEY=value
//   node pg-direct-stack.mjs gateway   serve /auth/v1 and /rest/v1
//
// Both follow what the desktop app's local stack did when it ran GoTrue and
// PostgREST behind a gateway of its own (it now runs neither; see
// desktop/src/local/secrets.js for its secrets today). They were adapted
// rather than imported: that code belonged to another application and was
// tied to its ports and its data directory.
import { createHmac, randomBytes } from "node:crypto";
import http from "node:http";
import { pipeline } from "node:stream";

const TEN_YEARS_S = 10 * 365 * 24 * 3600;

const base64url = (value) => Buffer.from(value).toString("base64url");

/** An HS256 token for a Postgres role, like Supabase's anon and service keys. */
function roleToken(role, secret) {
  const iat = Math.floor(Date.now() / 1000);
  const head = base64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = base64url(
    JSON.stringify({ iss: "mike-pg-direct", role, iat, exp: iat + TEN_YEARS_S }),
  );
  const signature = createHmac("sha256", secret)
    .update(`${head}.${body}`)
    .digest("base64url");
  return `${head}.${body}.${signature}`;
}

// Hex and base64url only, so the values need no quoting in a shell file, a
// connection string or a psql \set.
function printSecrets() {
  const jwtSecret = randomBytes(48).toString("hex");
  const password = () => randomBytes(24).toString("hex");
  const secrets = {
    OWNER_PASSWORD: password(),
    GOTRUE_PASSWORD: password(),
    AUTHENTICATOR_PASSWORD: password(),
    MIKE_APP_PASSWORD: password(),
    JWT_SECRET: jwtSecret,
    ANON_KEY: roleToken("anon", jwtSecret),
    SERVICE_ROLE_KEY: roleToken("service_role", jwtSecret),
    // The backend's own, where it signs people in itself (up --builtin-auth).
    MIKE_AUTH_PASSWORD: password(),
    MIKE_ACCOUNTS_PASSWORD: password(),
    AUTH_SESSION_SECRET: password(),
    USER_API_KEYS_ENCRYPTION_SECRET: password(),
  };
  for (const [name, value] of Object.entries(secrets)) {
    process.stdout.write(`${name}=${value}\n`);
  }
}

function serveGateway() {
  const { ANON_KEY, SERVICE_ROLE_KEY } = process.env;
  const [port, authPort, restPort] = ["GATEWAY_PORT", "AUTH_PORT", "REST_PORT"].map(
    (name) => Number(process.env[name]),
  );
  if (!ANON_KEY || !SERVICE_ROLE_KEY || !port || !authPort || !restPort) {
    throw new Error(
      "gateway needs ANON_KEY, SERVICE_ROLE_KEY, GATEWAY_PORT, AUTH_PORT and REST_PORT",
    );
  }
  const routes = [
    { prefix: "/auth/v1/", port: authPort },
    { prefix: "/rest/v1/", port: restPort },
  ];
  const refuse = (res, status, error) => {
    if (res.headersSent) return void res.destroy();
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error }));
  };

  // Connections are reused, as Supabase's gateway does: one for each request
  // uses up the machine's local ports in a benchmark. An idle one is dropped
  // long before an upstream would (PostgREST waits 30 s), since a request
  // written to a connection being closed would show up as a random 502.
  const agent = new http.Agent({ keepAlive: true, timeout: 2_000 });

  const server = http.createServer((req, res) => {
    // A web page can reach a loopback port; it cannot know these keys.
    if (req.headers.apikey !== ANON_KEY && req.headers.apikey !== SERVICE_ROLE_KEY) {
      return refuse(res, 401, "gateway key required");
    }
    const route = routes.find(({ prefix }) => req.url.startsWith(prefix));
    if (!route) return refuse(res, 404, "not found");

    const headers = { ...req.headers };
    delete headers.host;
    delete headers.connection;
    const upstream = http.request(
      {
        host: "127.0.0.1",
        port: route.port,
        path: req.url.slice(route.prefix.length - 1),
        method: req.method,
        headers,
        agent,
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode, upstreamRes.headers);
        pipeline(upstreamRes, res, () => {});
      },
    );
    // Also what /rest/v1 answers when the stack runs without PostgREST.
    upstream.on("error", () => refuse(res, 502, "upstream unavailable"));
    res.on("close", () => upstream.destroy());
    req.pipe(upstream);
  });
  server.on("error", (error) => {
    console.error(`gateway: ${error.message}`);
    process.exit(1);
  });
  server.listen(port, "127.0.0.1", () => console.log(`gateway: listening on ${port}`));
  process.on("SIGTERM", () => {
    server.close(() => process.exit(0));
    server.closeAllConnections();
  });
}

const command = process.argv[2];
if (command === "secrets") printSecrets();
else if (command === "gateway") serveGateway();
else {
  console.error("usage: pg-direct-stack.mjs secrets | gateway");
  process.exit(2);
}
