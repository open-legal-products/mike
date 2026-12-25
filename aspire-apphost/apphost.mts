// Aspire AppHost for local development: the same infrastructure as
// docker-compose.yml (Supabase Postgres, Auth, PostgREST and gateway, RustFS,
// Redis, Mailpit) as containers, with the backend and frontend running from
// source as npm dev processes (hot reload). See docs/local-development.md
// "Run with Aspire".
//
// docker-compose.yml stays the source of truth for images, environment and
// init steps; keep the two in step. Secrets come from Aspire's secret store
// (`aspire secret set`, see README.md), not from .env files. backend/.env is
// optional; the backend's dotenv still loads it, but never over a value set
// here.
//
// The JWT secret and anon/service_role keys are the well-known Supabase local
// demo values Compose uses: fine for localhost, never for an exposed host.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { connect } from "node:net";
import { resolve } from "node:path";
import { parseEnv } from "node:util";

import {
    createBuilder,
    HealthStatus,
    type ParameterResource,
} from "./.aspire/modules/aspire.mjs";

const repo = resolve(import.meta.dirname, "..");
const fromRepo = (path: string) => resolve(repo, path);

// Data volumes are named per checkout, like the secret store (which belongs to
// the checkout's path): a database written with one checkout's generated
// encryption secret is never opened with another's. The same checkout keeps
// its volumes across restarts.
const volumePrefix = `mike-aspire-${createHash("sha256").update(repo).digest("hex").slice(0, 8)}`;

// Compose interpolates ${NAME:-default} from the shell and the compose-root
// .env. Non-secret settings (URLs, GOTRUE_* switches) are read from the same
// sources so both stacks agree; empty counts as unset, as with `:-`.
const rootEnvPath = fromRepo(".env");
const rootEnv: Record<string, string | undefined> = existsSync(rootEnvPath)
    ? parseEnv(readFileSync(rootEnvPath, "utf8"))
    : {};
function setting(name: string, fallback: string): string {
    return process.env[name]?.trim() || rootEnv[name]?.trim() || fallback;
}

// The backend, storage and Redis ports can be moved (BACKEND_PORT, and
// Compose's STORAGE_PORT, STORAGE_CONSOLE_PORT and REDIS_PORT), so Mike can
// run beside another stack that holds 3001, 9000 or 6379.
function portSetting(name: string, fallback: number): number {
    const port = Number(setting(name, String(fallback)));
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`${name} must be a TCP port.`);
    return port;
}
const STORAGE_PORT = portSetting("STORAGE_PORT", 9000);
const STORAGE_CONSOLE_PORT = portSetting("STORAGE_CONSOLE_PORT", 9001);
const REDIS_PORT = portSetting("REDIS_PORT", 6379);

// Supabase's published demo secret and the keys signed with it, unless the
// shell or the root .env sets SUPABASE_JWT_SECRET (`npm run setup:secrets`
// writes it with both keys, as Compose reads them). The secret and the keys
// are always taken together: GoTrue and PostgREST reject keys signed with
// another secret.
const DEMO_JWT_SECRET = "super-secret-jwt-token-with-at-least-32-characters-long";
const DEMO_ANON_KEY =
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0";
const DEMO_SERVICE_ROLE_KEY =
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU";
// All three come from the first place that sets the secret (the shell, then
// the root .env), never some from each.
const supabaseSource = [process.env, rootEnv].find((env) => env.SUPABASE_JWT_SECRET?.trim());
const JWT_SECRET = supabaseSource?.SUPABASE_JWT_SECRET?.trim() || DEMO_JWT_SECRET;
const ANON_KEY = supabaseSource ? supabaseSource.SUPABASE_PUBLISHABLE_KEY?.trim() : DEMO_ANON_KEY;
const SERVICE_ROLE_KEY = supabaseSource ? supabaseSource.SUPABASE_SECRET_KEY?.trim() : DEMO_SERVICE_ROLE_KEY;
if (!ANON_KEY || !SERVICE_ROLE_KEY) {
    const where = supabaseSource === process.env ? "the shell" : "the root .env";
    throw new Error(
        `SUPABASE_JWT_SECRET is set in ${where}, so SUPABASE_PUBLISHABLE_KEY and SUPABASE_SECRET_KEY must be set there too.`,
    );
}

// Host ports match Compose so docs, mailed links and auth redirects still work.
const FRONTEND_PORT = 3000;
const BACKEND_PORT = portSetting("BACKEND_PORT", 3001);
const GATEWAY_PORT = 54321;
const DB_PORT = 54322;
const MAILPIT_PORT = 8025;
const MAILPIT_SMTP_PORT = 1025;

const frontendUrl = setting("FRONTEND_URL", `http://localhost:${FRONTEND_PORT}`);
const supabasePublicUrl = setting("SUPABASE_PUBLIC_URL", `http://localhost:${GATEWAY_PORT}`);
const nodeEnv = setting("NODE_ENV", "development");
const storagePublicUrl = setting("R2_PUBLIC_ENDPOINT_URL", `http://localhost:${STORAGE_PORT}`);

// Extra browser origins (the Word add-in, other clients) set in the shell or
// the root .env. Both the backend's CORS and the bucket's need them, so they
// are passed to the backend below as well; when unset, backend/.env still
// supplies them.
const originOverrides: Record<string, string> = {};
for (const name of ["WORD_ADDIN_URL", "ALLOWED_ORIGINS"]) {
    const value = process.env[name]?.trim() || rootEnv[name]?.trim();
    if (value) originOverrides[name] = value;
}

// storage-cors: the bucket CORS policy for direct browser uploads, computed by
// the backend's own origin parser from the backend's env (backend/.env plus
// the overrides the backend gets below). The script never fails; it falls
// back to the loopback origins and says why on stderr.
const corsOverrides: Record<string, string> = { FRONTEND_URL: frontendUrl, NODE_ENV: nodeEnv, ...originOverrides };
const storageCorsPolicy = execFileSync(
    process.execPath,
    ["--env-file-if-exists=backend/.env", "docker/storage-cors.mjs"],
    { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, ...corsOverrides } },
);

// Readiness probes for TCP services. A plain connect is not enough: Podman
// and Docker Desktop forward published ports from the host before the
// container listens, so each probe needs an answer from the service itself.
function tcpProbe(port: number, request: Buffer, isReady: (reply: Buffer) => boolean): Promise<boolean> {
    return new Promise((done) => {
        const socket = connect({ host: "127.0.0.1", port });
        const finish = (ok: boolean) => {
            socket.destroy();
            done(ok);
        };
        socket.setTimeout(2000, () => finish(false));
        socket.once("error", () => finish(false));
        socket.once("connect", () => socket.write(request));
        socket.once("data", (reply) => finish(isReady(reply)));
        socket.once("close", () => finish(false));
    });
}
const healthy = (ok: boolean) => ({ status: ok ? HealthStatus.Healthy : HealthStatus.Unhealthy });

const builder = await createBuilder();
const config = await builder.getConfiguration();

// --- Secrets, stored as `Parameters:<name>`. These four are generated and
// saved on the first run.
const generatedSecret = (name: string) =>
    builder.addParameterWithGeneratedValue(
        name,
        { minLength: 64, lower: true, upper: false, numeric: true, special: false },
        { secret: true, persist: true },
    );
const downloadSigningSecret = await generatedSecret("download-signing-secret");
const userApiKeysEncryptionSecret = await generatedSecret("user-api-keys-encryption-secret");
const storageAccessKey = await generatedSecret("storage-access-key");
const storageSecretKey = await generatedSecret("storage-secret-key");

// The optional ones (parameter name → environment variable) are passed on only
// when set: Aspire holds back a resource whose parameter has no value.
async function optionalSecrets(names: Record<string, string>): Promise<[string, ParameterResource][]> {
    const set: [string, ParameterResource][] = [];
    for (const [name, env] of Object.entries(names)) {
        if ((await config.getConfigValue(`Parameters:${name}`))?.trim()) {
            set.push([env, await builder.addParameter(name, { secret: true })]);
        }
    }
    return set;
}
const backendSecrets = await optionalSecrets({
    "anthropic-api-key": "ANTHROPIC_API_KEY",
    "openai-api-key": "OPENAI_API_KEY",
    "gemini-api-key": "GEMINI_API_KEY",
    "mistral-api-key": "MISTRAL_API_KEY",
    "openrouter-api-key": "OPENROUTER_API_KEY",
    "xai-api-key": "XAI_API_KEY",
    "bedrock-api-key": "AWS_BEARER_TOKEN_BEDROCK",
    "bedrock-aws-access-key-id": "BEDROCK_AWS_ACCESS_KEY_ID",
    "bedrock-aws-secret-access-key": "BEDROCK_AWS_SECRET_ACCESS_KEY",
    "bedrock-aws-session-token": "BEDROCK_AWS_SESSION_TOKEN",
    "bedrock-aws-region": "BEDROCK_AWS_REGION",
    "azure-api-key": "AZURE_API_KEY",
    "azure-openai-endpoint": "AZURE_OPENAI_ENDPOINT",
    "brave-search-api-key": "BRAVE_SEARCH_API_KEY",
    "tavily-api-key": "TAVILY_API_KEY",
});
const authSecrets = await optionalSecrets({
    "google-oauth-client-id": "GOTRUE_EXTERNAL_GOOGLE_CLIENT_ID",
    "google-oauth-client-secret": "GOTRUE_EXTERNAL_GOOGLE_SECRET",
});

// storage-guard: refuse RustFS's published default secret unless browsers
// reach storage on loopback. A generated secret never is that default, so
// only a secret set by hand needs the check. Same script Compose runs.
const chosenStorageSecret = await config.getConfigValue("Parameters:storage-secret-key");
if (chosenStorageSecret) {
    execFileSync(process.execPath, [fromRepo("docker/storage-guard.mjs")], {
        stdio: "inherit",
        env: { ...process.env, STORAGE_SECRET_KEY: chosenStorageSecret, R2_PUBLIC_ENDPOINT_URL: storagePublicUrl },
    });
}

// Postgres answers an SSLRequest with one byte, 'S' or 'N' (pg_isready's job
// in Compose). The image's first-boot init server listens on a socket only.
const SSL_REQUEST = Buffer.from([0, 0, 0, 8, 0x04, 0xd2, 0x16, 0x2f]);
await builder.addHealthCheck("db-ready", async () =>
    healthy(await tcpProbe(DB_PORT, SSL_REQUEST, (reply) => reply[0] === 0x53 || reply[0] === 0x4e)),
);
await builder.addHealthCheck("redis-ready", async () =>
    healthy(await tcpProbe(REDIS_PORT, Buffer.from("PING\r\n"), (reply) => reply.toString().startsWith("+PONG"))),
);

// --- Supabase: Postgres.
const db = await builder
    .addContainer("db", "supabase/postgres:17.6.1.136")
    .withEndpoint({ name: "tcp", port: DB_PORT, targetPort: 5432, isProxied: false })
    .withEnvironment("POSTGRES_PASSWORD", "postgres")
    .withEnvironment("POSTGRES_DB", "postgres")
    .withEnvironment("JWT_SECRET", JWT_SECRET)
    .withEnvironment("JWT_EXP", "3600")
    .withVolume("/var/lib/postgresql/data", { name: `${volumePrefix}-db-data` })
    .withBindMount(fromRepo("docker/db-init/roles.sql"), "/docker-entrypoint-initdb.d/zz-roles.sql", { isReadOnly: true })
    .withHealthCheck("db-ready");

// --- Local SMTP catcher. Auth emails land in its web inbox.
const mailpit = await builder
    .addContainer("mailpit", "axllent/mailpit:latest")
    .withHttpEndpoint({ name: "http", port: MAILPIT_PORT, targetPort: 8025, isProxied: false })
    .withEndpoint({ name: "smtp", port: MAILPIT_SMTP_PORT, targetPort: 1025, isProxied: false })
    .withEnvironment("MP_SMTP_AUTH_ACCEPT_ANY", "1")
    .withEnvironment("MP_SMTP_AUTH_ALLOW_INSECURE", "1");

// --- Supabase: Auth (GoTrue). The comments in docker-compose.yml explain
// each value; keep them identical.
const authEnv: Record<string, string> = {
    GOTRUE_API_HOST: "0.0.0.0",
    GOTRUE_API_PORT: "9999",
    API_EXTERNAL_URL: supabasePublicUrl,
    GOTRUE_DB_DRIVER: "postgres",
    GOTRUE_DB_DATABASE_URL: "postgres://supabase_auth_admin:postgres@db:5432/postgres",
    GOTRUE_SITE_URL: frontendUrl,
    GOTRUE_URI_ALLOW_LIST: "*",
    GOTRUE_JWT_SECRET: JWT_SECRET,
    GOTRUE_JWT_EXP: "3600",
    GOTRUE_JWT_AUD: "authenticated",
    GOTRUE_JWT_DEFAULT_GROUP_NAME: "authenticated",
    GOTRUE_JWT_ADMIN_ROLES: "service_role",
    GOTRUE_PASSWORD_MIN_LENGTH: "10",
    GOTRUE_DISABLE_SIGNUP: setting("GOTRUE_DISABLE_SIGNUP", "false"),
    GOTRUE_EXTERNAL_EMAIL_ENABLED: "true",
    GOTRUE_EXTERNAL_PHONE_ENABLED: "false",
    GOTRUE_EXTERNAL_GOOGLE_ENABLED: setting("GOTRUE_EXTERNAL_GOOGLE_ENABLED", "true"),
    GOTRUE_EXTERNAL_GOOGLE_REDIRECT_URI: `${supabasePublicUrl}/auth/v1/callback`,
    GOTRUE_MAILER_AUTOCONFIRM: setting("GOTRUE_MAILER_AUTOCONFIRM", "false"),
    GOTRUE_SMTP_HOST: "mailpit",
    GOTRUE_SMTP_PORT: "1025",
    GOTRUE_SMTP_ADMIN_EMAIL: "admin@mike.local",
    GOTRUE_SMTP_SENDER_NAME: "Mike",
    GOTRUE_MAILER_URLPATHS_CONFIRMATION: "/auth/v1/verify",
    GOTRUE_MAILER_URLPATHS_RECOVERY: "/auth/v1/verify",
    GOTRUE_MAILER_URLPATHS_INVITE: "/auth/v1/verify",
    GOTRUE_MAILER_URLPATHS_EMAIL_CHANGE: "/auth/v1/verify",
    GOTRUE_MAILER_OTP_LENGTH: "10",
    GOTRUE_MAILER_OTP_EXP: setting("GOTRUE_MAILER_OTP_EXP", "600"),
    GOTRUE_RATE_LIMIT_HEADER: "X-Mike-Client-IP",
    GOTRUE_RATE_LIMIT_VERIFY: "30",
    GOTRUE_RATE_LIMIT_TOKEN_REFRESH: "150",
    GOTRUE_RATE_LIMIT_OTP: "30",
    GOTRUE_RATE_LIMIT_EMAIL_SENT: setting("GOTRUE_RATE_LIMIT_EMAIL_SENT", "100"),
};
let authBuilder = builder.addContainer("auth", "supabase/gotrue:v2.189.0").waitFor(db).waitFor(mailpit);
for (const [name, value] of Object.entries(authEnv)) authBuilder = authBuilder.withEnvironment(name, value);
// Google sign-in, when its client id and secret are set.
for (const [name, value] of authSecrets) authBuilder = authBuilder.withEnvironment(name, value);
const auth = await authBuilder;

// --- Supabase: data API (PostgREST).
const rest = await builder
    .addContainer("rest", "postgrest/postgrest:v14.12")
    .withEnvironment("PGRST_DB_URI", "postgres://authenticator:postgres@db:5432/postgres")
    .withEnvironment("PGRST_DB_SCHEMAS", "public")
    .withEnvironment("PGRST_DB_ANON_ROLE", "anon")
    .withEnvironment("PGRST_JWT_SECRET", JWT_SECRET)
    .waitFor(db);

// --- Supabase: gateway. Browsers use 8000 (published on GATEWAY_PORT); the
// backend uses the internal 8001 listener, which Compose never publishes. Here
// the backend runs on the host, so 8001 is reached through an Aspire-proxied
// loopback port instead. gateway.conf resolves upstreams through Docker's
// embedded DNS (127.0.0.11); Podman's DNS lives elsewhere, so the copy nginx
// loads points `resolver` at the container's own nameserver.
const gatewayScript = [
    "ns=$(awk '/^nameserver [0-9.]+$/ { print $2; exit }' /etc/resolv.conf)",
    'sed "s/resolver 127\\.0\\.0\\.11 /resolver ${ns:-127.0.0.11} /" /mike/gateway.conf > /etc/nginx/conf.d/default.conf',
    "exec nginx -g 'load_module modules/ngx_http_js_module.so; daemon off;'",
].join("\n");
const gateway = await builder
    .addContainer("gateway", "nginx:1.31-alpine")
    .withEntrypoint("sh")
    .withArgs(["-c", gatewayScript])
    .withHttpEndpoint({ name: "http", port: GATEWAY_PORT, targetPort: 8000, isProxied: false })
    .withHttpEndpoint({ name: "internal", targetPort: 8001 })
    .withBindMount(fromRepo("supabase/gateway.conf"), "/mike/gateway.conf", { isReadOnly: true })
    .withBindMount(fromRepo("supabase/verify_backoff.js"), "/etc/nginx/njs/verify_backoff.js", { isReadOnly: true })
    .withHttpHealthCheck({ path: "/rest/v1/", endpointName: "http" })
    .waitFor(auth)
    .waitFor(rest);

// --- One-shot: load schema.sql on a new volume, then apply pending
// migrations with migrate.sh (the ledger in public.schema_migrations), then
// grant service_role. Same script as Compose's db-init, run with the Postgres
// image's psql against bind-mounted sources instead of the backend image.
const dbInitScript = String.raw`
until psql "$DB" -tAc "select to_regclass('auth.users')" | grep -q auth; do
  echo "waiting for auth schema..."; sleep 2;
done
if ! psql "$DB" -tAc "select to_regclass('public.user_profiles')" | grep -q user_profiles; then
  psql "$DB" -v ON_ERROR_STOP=1 -f /app/schema.sql || exit 1;
elif ! psql "$DB" -tAc "select to_regclass('public.schema_migrations')" | grep -q schema_migrations; then
  bash /app/docker/db-init/adopt-ledger.sh || exit 1;
fi
bash /app/scripts/migrate.sh up || exit 1;
psql "$DB" -c "grant usage on schema public to service_role;
  grant all privileges on all tables in schema public to service_role;
  grant all privileges on all sequences in schema public to service_role;
  notify pgrst, 'reload schema';"
`;
const dbInit = await builder
    .addContainer("db-init", "supabase/postgres:17.6.1.136")
    .withEntrypoint("bash")
    .withArgs(["-c", dbInitScript])
    .withEnvironment("DB", "postgres://postgres:postgres@db:5432/postgres")
    .withEnvironment("DATABASE_URL", "postgres://postgres:postgres@db:5432/postgres")
    .withEnvironment("MIGRATIONS_DIR", "/app/migrations")
    .withEnvironment("MIGRATE_SH", "/app/scripts/migrate.sh")
    .withBindMount(fromRepo("backend/schema.sql"), "/app/schema.sql", { isReadOnly: true })
    .withBindMount(fromRepo("backend/migrations"), "/app/migrations", { isReadOnly: true })
    .withBindMount(fromRepo("backend/scripts"), "/app/scripts", { isReadOnly: true })
    .withBindMount(fromRepo("docker/db-init"), "/app/docker/db-init", { isReadOnly: true })
    .waitFor(db)
    .waitFor(auth);

// --- S3-compatible object storage (RustFS).
const storage = await builder
    .addContainer("storage", "rustfs/rustfs:latest")
    .withHttpEndpoint({ name: "s3", port: STORAGE_PORT, targetPort: 9000, isProxied: false })
    .withHttpEndpoint({ name: "console", port: STORAGE_CONSOLE_PORT, targetPort: 9001, isProxied: false })
    .withEnvironment("RUSTFS_VOLUMES", "/data")
    .withEnvironment("RUSTFS_ADDRESS", "0.0.0.0:9000")
    .withEnvironment("RUSTFS_CONSOLE_ADDRESS", "0.0.0.0:9001")
    .withEnvironment("RUSTFS_CONSOLE_ENABLE", "true")
    .withEnvironment("RUSTFS_ACCESS_KEY", storageAccessKey)
    .withEnvironment("RUSTFS_SECRET_KEY", storageSecretKey)
    .withVolume("/data", { name: `${volumePrefix}-storage-data` });

// --- One-shot: create the bucket and install the CORS policy computed above.
const createBucketScript = String.raw`
printf '%s' "$STORAGE_CORS_POLICY" > /tmp/storage-cors.json
until aws --endpoint-url http://storage:9000 s3 ls; do echo 'waiting for storage'; sleep 2; done
aws --endpoint-url http://storage:9000 s3 mb s3://mike || true
aws --endpoint-url http://storage:9000 s3api put-bucket-cors --bucket mike --cors-configuration file:///tmp/storage-cors.json
`;
const createBucket = await builder
    .addContainer("createbucket", "amazon/aws-cli")
    .withEntrypoint("/bin/sh")
    .withArgs(["-c", createBucketScript])
    .withEnvironment("AWS_ACCESS_KEY_ID", storageAccessKey)
    .withEnvironment("AWS_SECRET_ACCESS_KEY", storageSecretKey)
    .withEnvironment("AWS_DEFAULT_REGION", "us-east-1")
    .withEnvironment("STORAGE_CORS_POLICY", storageCorsPolicy)
    .waitFor(storage);

// --- Redis: BullMQ job queues, AOF persistence on.
const redis = await builder
    .addContainer("redis", "redis:7-alpine")
    .withArgs(["redis-server", "--appendonly", "yes"])
    .withEndpoint({ name: "tcp", port: REDIS_PORT, targetPort: 6379, isProxied: false })
    .withVolume("/data", { name: `${volumePrefix}-redis-data` })
    .withHealthCheck("redis-ready");

// Topology shared by the backend and the skill sync: Compose's
// overrides, pointed at the host ports instead of the container names.
const gatewayInternal = gateway.getEndpoint("internal");
const storageEnv: Record<string, string | ParameterResource> = {
    R2_ENDPOINT_URL: `http://localhost:${STORAGE_PORT}`,
    R2_ACCESS_KEY_ID: storageAccessKey,
    R2_SECRET_ACCESS_KEY: storageSecretKey,
    R2_BUCKET_NAME: "mike",
};

// npm install before each start, so a pull that changes dependencies just works.
const npmInstall = { install: true, installCommand: "install", installArgs: ["--no-audit", "--no-fund"] };

// --- Import the mike-skills catalog before the backend starts, as Compose
// does. It installs the backend's packages first (skill-sync-installer), so the
// backend does not install them again. If GitHub cannot be reached, it keeps
// the catalog it has and still finishes successfully.
let skillSyncBuilder = builder
    .addJavaScriptApp("skill-sync", "../backend", { runScriptName: "sync:skills:dev" })
    .withNpm(npmInstall)
    .withEnvironment("SUPABASE_URL", gatewayInternal)
    .withEnvironment("SUPABASE_SECRET_KEY", SERVICE_ROLE_KEY);
for (const [name, value] of Object.entries(storageEnv)) skillSyncBuilder = skillSyncBuilder.withEnvironment(name, value);
const skillSync = await skillSyncBuilder.waitForCompletion(dbInit).waitForCompletion(createBucket).waitFor(gateway);

// --- Backend from source (`npm run dev`: tsx watch). Its secrets and keys
// come from the secret store.
let backendBuilder = builder
    .addJavaScriptApp("backend", "../backend", { runScriptName: "dev" })
    .withNpm({ install: false })
    .withHttpEndpoint({ port: BACKEND_PORT, env: "PORT", isProxied: false })
    .withHttpHealthCheck({ path: "/health" })
    .withEnvironment("NODE_ENV", nodeEnv)
    .withEnvironment("FRONTEND_URL", frontendUrl)
    .withEnvironment("API_PUBLIC_URL", setting("API_PUBLIC_URL", `http://localhost:${FRONTEND_PORT}/api`))
    .withEnvironment("SUPABASE_URL", gatewayInternal)
    .withEnvironment("SUPABASE_PUBLISHABLE_KEY", ANON_KEY)
    .withEnvironment("SUPABASE_SECRET_KEY", SERVICE_ROLE_KEY)
    .withEnvironment("R2_PUBLIC_ENDPOINT_URL", storagePublicUrl)
    .withEnvironment("OLLAMA_BASE_URL", setting("OLLAMA_BASE_URL", "http://localhost:11434/v1"))
    .withEnvironment("REDIS_URL", setting("REDIS_URL", `redis://localhost:${REDIS_PORT}`))
    .withEnvironment("ASYNC_DOCUMENT_CONVERSION", setting("ASYNC_DOCUMENT_CONVERSION", "true"))
    .withEnvironment("ASYNC_TABULAR_EXTRACTION", setting("ASYNC_TABULAR_EXTRACTION", "true"))
    .withEnvironment("WORKERS_MODE", setting("WORKERS_MODE", "thread"));
for (const [name, value] of Object.entries(storageEnv)) backendBuilder = backendBuilder.withEnvironment(name, value);
for (const [name, value] of Object.entries(originOverrides)) backendBuilder = backendBuilder.withEnvironment(name, value);
backendBuilder = backendBuilder
    .withEnvironment("DOWNLOAD_SIGNING_SECRET", downloadSigningSecret)
    .withEnvironment("USER_API_KEYS_ENCRYPTION_SECRET", userApiKeysEncryptionSecret);
for (const [name, value] of backendSecrets) backendBuilder = backendBuilder.withEnvironment(name, value);
const backend = await backendBuilder
    .waitForCompletion(skillSync)
    .waitFor(gateway)
    .waitFor(auth)
    .waitFor(rest)
    .waitFor(redis);

// --- Frontend from source (`npm run dev`: next dev). Its /api route proxies
// to the backend.
await builder
    .addJavaScriptApp("frontend", "../frontend", { runScriptName: "dev" })
    .withNpm(npmInstall)
    .withHttpEndpoint({ port: FRONTEND_PORT, env: "PORT", isProxied: false })
    .withEnvironment("API_BASE_URL", `http://localhost:${BACKEND_PORT}`)
    .withExternalHttpEndpoints()
    .waitFor(backend);

await builder.build().run();
