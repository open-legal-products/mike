import { describe, expect, it } from "vitest";
import { downloadSigningSecretProblem } from "../signingSecret";

// The storage broker holds the download-signing secret in a split deployment
// and checks it before listening, with the API's rules.
describe("downloadSigningSecretProblem", () => {
  it("refuses a missing secret, the published placeholder and a short value", () => {
    expect(downloadSigningSecretProblem({})).toMatch(/required/);
    expect(
      downloadSigningSecretProblem({
        DOWNLOAD_SIGNING_SECRET: "replace-with-a-random-32-byte-hex-string",
      }),
    ).toMatch(/\.env\.example placeholder/);
    expect(downloadSigningSecretProblem({ DOWNLOAD_SIGNING_SECRET: "short" })).toMatch(
      /at least 32 characters/,
    );
  });

  it("accepts a real secret", () => {
    expect(downloadSigningSecretProblem({ DOWNLOAD_SIGNING_SECRET: "a".repeat(64) })).toBeNull();
  });
});
