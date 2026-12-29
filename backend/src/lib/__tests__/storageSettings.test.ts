import { describe, expect, it } from "vitest";
import {
  hasAzureAccountKey,
  s3BrowserEndpoint,
  s3Setting,
  storageConfigurationWarnings,
  storageDriver,
} from "../storageSettings";

const env = (values: Record<string, string>) => values as NodeJS.ProcessEnv;

describe("storageDriver", () => {
  it.each([
    [undefined, "s3"], ["", "s3"], ["s3", "s3"], ["fs", "fs"], ["supabase", "supabase"],
    ["azure", "azure"], [" GCS ", "gcs"], ["minio", "s3"],
  ])("reads %j as %s", (value, driver) => {
    expect(storageDriver(env(value === undefined ? {} : { STORAGE_DRIVER: value }))).toBe(driver);
  });
});

describe("S3 settings", () => {
  it("uses the S3_* name first and a blank one not at all", () => {
    const both = { S3_ENDPOINT_URL: "https://new.test", R2_ENDPOINT_URL: "https://old.test" };
    expect(s3Setting("endpoint", env(both))).toEqual({ name: "S3_ENDPOINT_URL", value: "https://new.test" });
    expect(s3Setting("endpoint", env({ ...both, S3_ENDPOINT_URL: " " }))).toEqual({
      name: "R2_ENDPOINT_URL",
      value: "https://old.test",
    });
    expect(s3Setting("endpoint", env({}))).toBeNull();
  });

  it("sends browsers to an older public endpoint before a newer internal one", () => {
    expect(
      s3BrowserEndpoint(env({ S3_ENDPOINT_URL: "http://storage:9000", R2_PUBLIC_ENDPOINT_URL: "https://files.test" })),
    ).toEqual({ name: "R2_PUBLIC_ENDPOINT_URL", value: "https://files.test" });
  });
});

describe("storageConfigurationWarnings", () => {
  const warn = (values: Record<string, string>) => storageConfigurationWarnings(env(values));

  it("is quiet for an install that sets only the older names", () => {
    expect(warn({ R2_ENDPOINT_URL: "https://a.r2.cloudflarestorage.com", R2_BUCKET_NAME: "mike" })).toEqual([]);
    expect(warn({ S3_BUCKET_NAME: "mike", R2_BUCKET_NAME: "mike" })).toEqual([]);
  });

  it("names two settings that disagree, never their values", () => {
    const [warning, ...rest] = warn({ S3_SECRET_ACCESS_KEY: "PRIVATE-1", R2_SECRET_ACCESS_KEY: "PRIVATE-2" });
    expect(rest).toEqual([]);
    expect(warning).toMatch(/S3_SECRET_ACCESS_KEY and R2_SECRET_ACCESS_KEY/);
    expect(warning).not.toContain("PRIVATE");
  });

  it("asks for the region of an Amazon bucket", () => {
    const S3_ENDPOINT_URL = "https://s3.eu-west-1.amazonaws.com";
    expect(warn({ S3_ENDPOINT_URL })).toEqual([expect.stringMatching(/S3_REGION/)]);
    expect(warn({ S3_ENDPOINT_URL, S3_REGION: "eu-west-1" })).toEqual([]);
    expect(warn({ S3_ENDPOINT_URL: "https://amazonaws.com.evil.test" })).toEqual([]);
  });

  it("says that Azure and Google storage are experimental, and when they are off", () => {
    const AZURE_STORAGE_CONNECTION_STRING = "AccountName=a;AccountKey=PRIVATE";
    expect(warn({ STORAGE_DRIVER: "azure", AZURE_STORAGE_CONNECTION_STRING })).toEqual([
      expect.stringMatching(/azure is experimental/),
    ]);
    expect(warn({ STORAGE_DRIVER: "azure" })).toHaveLength(2);
    expect(warn({ STORAGE_DRIVER: "gcs", GCS_BUCKET_NAME: "b" })).toEqual([
      expect.stringMatching(/gcs is experimental/),
    ]);
    expect(warn({ STORAGE_DRIVER: "gcs" })).toHaveLength(2);
  });

  it("says when a driver name is unknown", () => {
    expect(warn({ STORAGE_DRIVER: "azzure" })).toEqual([expect.stringMatching(/not one of/)]);
  });
});

it("recognises a connection string that can sign", () => {
  expect(hasAzureAccountKey("AccountName=a;AccountKey=abc==")).toBe(true);
  expect(hasAzureAccountKey("BlobEndpoint=https://a.test;SharedAccessSignature=sv=1")).toBe(false);
  expect(hasAzureAccountKey(undefined)).toBe(false);
});
