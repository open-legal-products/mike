// Value checks for the signing secrets, shared by the API's startup
// validation (lib/runtimeConfig.ts) and the storage broker, which holds the
// download-signing secret in a split deployment and loads nothing else of the
// API's configuration.

export const DOWNLOAD_SIGNING_SECRET_PLACEHOLDER = "replace-with-a-random-32-byte-hex-string";

/**
 * Why a configured secret is unusable (the published .env.example
 * placeholder, or too short to be a real secret), or null. Consumers use the
 * raw value, so whitespace-only values are configured secrets, not the
 * absent/empty values they reject on first use.
 */
export function signingSecretProblem(
  name: string,
  rawValue: string,
  placeholder: string,
): string | null {
  const value = rawValue.trim();
  if (value === placeholder) {
    return `${name} is still set to the .env.example placeholder; generate a unique value (openssl rand -hex 32)`;
  }
  if (value.length < 32) return `${name} must contain at least 32 characters`;
  return null;
}

/**
 * The storage broker's check of the download-signing secret it holds: the
 * same placeholder and length rules the API applies before serving.
 */
export function downloadSigningSecretProblem(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const rawValue = env.DOWNLOAD_SIGNING_SECRET;
  if (!rawValue) return "DOWNLOAD_SIGNING_SECRET is required";
  return signingSecretProblem(
    "DOWNLOAD_SIGNING_SECRET",
    rawValue,
    DOWNLOAD_SIGNING_SECRET_PLACEHOLDER,
  );
}
