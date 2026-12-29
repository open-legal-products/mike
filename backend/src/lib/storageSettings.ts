/**
 * Reading the object-storage settings: which driver is chosen, and the
 * S3-compatible driver's endpoint and keys.
 *
 * The S3 settings were first named R2_*, after Cloudflare R2, though they
 * always worked with other S3-compatible services. S3_* are their names now.
 * An R2_* value is still used wherever its S3_* name is unset or blank, so an
 * existing install needs no change.
 */

export type StorageDriver = "s3" | "fs" | "supabase" | "azure" | "gcs";

const DRIVERS: readonly StorageDriver[] = ["s3", "fs", "supabase", "azure", "gcs"];

function chosenDriver(env: NodeJS.ProcessEnv): string {
  return env.STORAGE_DRIVER?.trim().toLowerCase() || "s3";
}

/** The driver STORAGE_DRIVER selects. An unknown name means S3, as it always has. */
export function storageDriver(env: NodeJS.ProcessEnv = process.env): StorageDriver {
  const chosen = chosenDriver(env);
  return DRIVERS.find((driver) => driver === chosen) ?? "s3";
}

// Each setting's name, then the older name that still works. Spelled out so a
// search for a variable finds it here.
const S3_NAMES = {
  endpoint: ["S3_ENDPOINT_URL", "R2_ENDPOINT_URL"],
  publicEndpoint: ["S3_PUBLIC_ENDPOINT_URL", "R2_PUBLIC_ENDPOINT_URL"],
  accessKeyId: ["S3_ACCESS_KEY_ID", "R2_ACCESS_KEY_ID"],
  secretAccessKey: ["S3_SECRET_ACCESS_KEY", "R2_SECRET_ACCESS_KEY"],
  bucket: ["S3_BUCKET_NAME", "R2_BUCKET_NAME"],
  region: ["S3_REGION"],
} as const;

export type S3Setting = keyof typeof S3_NAMES;

/** A setting's value and the variable it came from, or null when unset or blank. */
export function s3Setting(
  setting: S3Setting,
  env: NodeJS.ProcessEnv = process.env,
): { name: string; value: string } | null {
  for (const name of S3_NAMES[setting]) {
    const value = env[name]?.trim();
    if (value) return { name, value };
  }
  return null;
}

/** The endpoint browsers use: the public one, or the server's own. */
export function s3BrowserEndpoint(
  env: NodeJS.ProcessEnv = process.env,
): { name: string; value: string } | null {
  return s3Setting("publicEndpoint", env) ?? s3Setting("endpoint", env);
}

/** Whether a connection string has the key that signs browser URLs. */
export function hasAzureAccountKey(connectionString: string | undefined): boolean {
  return /(?:^|;)\s*AccountKey=[^;\s]/i.test(connectionString ?? "");
}

function isAmazonEndpoint(endpoint: string): boolean {
  try {
    return /(?:^|\.)amazonaws\.com(?:\.cn)?$/i.test(new URL(endpoint).hostname);
  } catch {
    return false;
  }
}

function s3Warnings(env: NodeJS.ProcessEnv): string[] {
  const warnings: string[] = [];
  for (const names of Object.values(S3_NAMES)) {
    const [name, older] = names;
    const value = env[name]?.trim();
    const olderValue = older && env[older]?.trim();
    if (value && olderValue && value !== olderValue) {
      warnings.push(`${name} and ${older} have different values; ${name} is used. Remove ${older}, its older name.`);
    }
  }
  const endpoint = s3Setting("endpoint", env);
  if (endpoint && isAmazonEndpoint(endpoint.value) && !s3Setting("region", env)) {
    warnings.push(
      `${endpoint.name} is Amazon S3 but S3_REGION is not set: Amazon refuses requests signed without the bucket's region. Set S3_REGION, for example to eu-west-1 (docs/deployment.md).`,
    );
  }
  return warnings;
}

/**
 * What an operator should know about the storage settings, for the boot log.
 * Names variables, never their values.
 */
export function storageConfigurationWarnings(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  switch (storageDriver(env)) {
    case "azure":
      return [
        "STORAGE_DRIVER=azure is experimental and has not been tested against a real Azure account. Read its limits before keeping real documents in it (docs/deployment.md).",
        ...(hasAzureAccountKey(env.AZURE_STORAGE_CONNECTION_STRING)
          ? []
          : ["File storage is off: STORAGE_DRIVER=azure needs AZURE_STORAGE_CONNECTION_STRING, with an AccountKey in it."]),
      ];
    case "gcs":
      return [
        "STORAGE_DRIVER=gcs is experimental and has not been tested against a real Google Cloud project. Read its limits before keeping real documents in it (docs/deployment.md).",
        ...(env.GCS_BUCKET_NAME?.trim()
          ? []
          : ["File storage is off: STORAGE_DRIVER=gcs needs GCS_BUCKET_NAME."]),
      ];
    case "s3":
      return [
        ...(chosenDriver(env) === "s3"
          ? []
          : [`STORAGE_DRIVER is not one of ${DRIVERS.join(", ")}, so the S3 driver is used.`]),
        ...s3Warnings(env),
      ];
    default:
      return [];
  }
}
