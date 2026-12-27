// Exit non-zero when the bundled object store would run with RustFS's
// published default secret while browsers reach it somewhere other than
// loopback. docker-compose.yml starts `storage` only after this exits 0.
//
//   STORAGE_SECRET_KEY      the root secret storage is about to start with
//   R2_PUBLIC_ENDPOINT_URL  the storage URL the backend signs for browsers
//
// A non-loopback R2_PUBLIC_ENDPOINT_URL means the S3 API is reachable from
// users' machines, usually through a reverse proxy forwarding to
// storage:9000. RustFS checks the signature, not the network path, so a
// request signed with the default pair would be accepted as root there.
//
// Self-contained on purpose: a compose file from this checkout may run a
// published backend image from an earlier release. The loopback rule matches
// LOOPBACK_HOST in backend/src/lib/runtimeConfig.ts, which refuses the same
// configuration at backend boot.

const DEFAULT_SECRET = "rustfsadmin";
const LOOPBACK_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i;

const secret = process.env.STORAGE_SECRET_KEY?.trim() ?? "";
const endpoint = process.env.R2_PUBLIC_ENDPOINT_URL?.trim() ?? "";

let host = "";
try {
  host = new URL(endpoint).hostname;
} catch {
  // An unparsable endpoint is not known to be loopback.
}

if (secret === DEFAULT_SECRET && !LOOPBACK_HOST.test(host)) {
  console.error(
    "storage-guard: R2_PUBLIC_ENDPOINT_URL is not a loopback address, so " +
      "storage would be reachable with RustFS's published default " +
      "credentials. Set STORAGE_ACCESS_KEY and STORAGE_SECRET_KEY in the " +
      "compose-root .env (npm run setup:secrets generates them), then run " +
      "docker compose up again. See docs/deployment.md.",
  );
  process.exit(1);
}
