// The storage broker: a small private HTTP service, and the only
// request-serving process that holds the bucket keys and the download-signing
// secret. The API reaches object storage through it (lib/storage/broker.ts)
// when STORAGE_BROKER_URL is set; see lib/storageBroker/server.ts.
//
//   scripts/run-role.sh storage-broker node dist/storageBroker.js
//
// Listens on STORAGE_BROKER_HOST:STORAGE_BROKER_PORT (default
// 127.0.0.1:3002). Bind it to an address only the API can reach: it accepts
// any signed-in user's token and serves exactly what that user may read.

import "dotenv/config";
import "./scopeRoleSecrets";
import { assertRoleSecrets } from "./lib/roleSecrets";
import { downloadSigningSecretProblem } from "./lib/signingSecret";
import { createFilesystemStorageAdapter } from "./lib/storage/filesystem";
import { createS3StorageAdapter } from "./lib/storage/s3";
import type { StorageAdapter } from "./lib/storage/adapter";
import { storageDriver } from "./lib/storageSettings";
import { createDatabaseAuthorizer, type BrokerUserClient } from "./lib/storageBroker/authorizer";
import { createStorageBrokerApp } from "./lib/storageBroker/server";
import {
  brokerDatabaseConfiguration,
  brokerDirectDatabaseUrl,
  createBrokerDirectClient,
  createBrokerUserClient,
  openBrokerDirectDatabase,
} from "./lib/storageBroker/userClient";

function configuredAdapter(): StorageAdapter {
  const driver = storageDriver();
  switch (driver) {
    case "fs":
      return createFilesystemStorageAdapter();
    case "supabase":
      // The Supabase Storage API is reached with the database secret key,
      // which this role must not hold. Supabase Storage's S3-compatible
      // endpoint and S3 access keys give storage access alone.
      throw new Error(
        "STORAGE_DRIVER=supabase needs the database secret key; with the storage broker, use Supabase Storage's S3 endpoint (STORAGE_DRIVER unset, S3_ENDPOINT_URL=https://<project>.supabase.co/storage/v1/s3 and its S3 access keys)",
      );
    case "azure":
    case "gcs":
      throw new Error(
        `STORAGE_DRIVER=${driver} is not available with the storage broker, which serves the S3 and filesystem drivers`,
      );
    default:
      return createS3StorageAdapter();
  }
}

function positiveInteger(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/** How the broker asks the database about one user: directly, or through the data API. */
async function userClients(): Promise<(token: string) => BrokerUserClient> {
  const direct = brokerDirectDatabaseUrl();
  if (direct) {
    const database = openBrokerDirectDatabase(direct);
    await database.verify();
    return (token) => createBrokerDirectClient(database, token);
  }
  const database = brokerDatabaseConfiguration();
  return (token) => createBrokerUserClient(database, token);
}

async function main(): Promise<void> {
  assertRoleSecrets("storage-broker");
  const secretProblem = downloadSigningSecretProblem();
  if (secretProblem) throw new Error(secretProblem);
  const clientFor = await userClients();
  const adapter = configuredAdapter();
  if (!adapter.enabled) throw new Error(adapter.configurationHint);

  const app = createStorageBrokerApp({
    adapter,
    authorizer: createDatabaseAuthorizer(clientFor),
    maxUploadBytes: positiveInteger(process.env.STORAGE_BROKER_MAX_UPLOAD_BYTES, 2 * 1024 ** 3),
    maxUrlSeconds: positiveInteger(process.env.STORAGE_BROKER_MAX_URL_SECONDS, 3600),
    spoolDir: process.env.STORAGE_BROKER_SPOOL_DIR?.trim() || undefined,
  });

  const host = process.env.STORAGE_BROKER_HOST?.trim() || "127.0.0.1";
  const port = positiveInteger(process.env.STORAGE_BROKER_PORT, 3002);
  const server = app.listen(port, host, () => {
    console.log(`Storage broker listening on ${host}:${port}`);
  });
  server.on("error", (error) => {
    console.error("[storage-broker] cannot listen", (error as NodeJS.ErrnoException).code);
    process.exit(1);
  });
  const stop = () => server.close(() => process.exit(0));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "storage broker failed to start");
  process.exit(1);
});
