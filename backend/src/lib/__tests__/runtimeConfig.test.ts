import { afterAll, describe, expect, it, vi } from "vitest";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  diagnosticErrorTags,
  diagnosticEvent,
} from "../observability/sentryPrivacy";
import {
  extractionLauncherWarnings,
  uploadConversionTimeoutMs,
  uploadJobWallClockMs,
  uploadProcessingConfiguration,
  storagePublicEndpointWarnings,
  trustProxyHops,
  uploadSessionRateLimitConfiguration,
  validateRuntimeConfiguration,
  validateWorkerConfiguration,
  authSessionMaxMs,
} from "../runtimeConfig";

const validProduction = {
  NODE_ENV: "production",
  SUPABASE_URL: "https://project.supabase.co",
  SUPABASE_PUBLISHABLE_KEY: "publishable-key",
  SUPABASE_SECRET_KEY: "service-role-key",
  FRONTEND_URL: "https://app.example.test",
  API_PUBLIC_URL: "https://app.example.test/api",
  DOWNLOAD_SIGNING_SECRET: "d".repeat(64),
  USER_API_KEYS_ENCRYPTION_SECRET: "u".repeat(64),
} as NodeJS.ProcessEnv;

// The anon and service_role JWTs that docker-compose.yml and `supabase start`
// ship: signed with Supabase's published demo JWT secret, so anyone can mint
// an equivalent service_role token for a server that accepts them.
const SUPABASE_DEMO_ANON_KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0";
const SUPABASE_DEMO_SERVICE_ROLE_KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU";

describe("how long a session of the built-in sign-in lasts at most", () => {
  const DAY = 24 * 60 * 60 * 1000;
  it("is 30 days unless a number of days is given", () => {
    for (const value of [undefined, "", " "]) expect(authSessionMaxMs({ AUTH_SESSION_MAX_DAYS: value }), String(value)).toBe(30 * DAY);
    for (const value of ["1", " 7 ", "90", "9999"]) expect(authSessionMaxMs({ AUTH_SESSION_MAX_DAYS: value }), value).toBe(Number(value) * DAY);
  });

  it("never becomes endless by a value that is no number of days", () => {
    for (const value of ["0", "-1", "1.5", "forever", "10000", "Infinity"]) expect(authSessionMaxMs({ AUTH_SESSION_MAX_DAYS: value }), value).toBe(30 * DAY);
  });

  it("is refused at startup when it is no number of days, only with the built-in sign-in", () => {
    const refusal = /AUTH_SESSION_MAX_DAYS must be a number of days from 1 to 9999/;
    const problems = (env: NodeJS.ProcessEnv) => {
      try {
        validateRuntimeConfiguration(env);
        return "";
      } catch (error) {
        return (error as Error).message;
      }
    };
    for (const value of ["0", "-1", "1.5", "forever", "10000"]) {
      expect(problems({ ...validProduction, AUTH_DRIVER: "builtin", AUTH_SESSION_MAX_DAYS: value }), value).toMatch(refusal);
      expect(problems({ ...validProduction, AUTH_SESSION_MAX_DAYS: value }), value).not.toMatch(refusal);
    }
    for (const value of [undefined, "", "1", "90"]) {
      expect(problems({ ...validProduction, AUTH_DRIVER: "builtin", AUTH_SESSION_MAX_DAYS: value }), String(value)).not.toMatch(refusal);
    }
  });
});

describe("proxies in front of the API", () => {
  it("counts none when told so, which used to be read as one", () => {
    for (const value of ["0", "00", " 0 "]) expect(trustProxyHops({ TRUST_PROXY_HOPS: value }), value).toBe(0);
    for (const value of ["1", "2", "10"]) expect(trustProxyHops({ TRUST_PROXY_HOPS: value }), value).toBe(Number(value));
  });

  it("assumes one when nothing usable is said, as before", () => {
    for (const value of [undefined, "", " ", "-1", "two"]) expect(trustProxyHops({ TRUST_PROXY_HOPS: value }), String(value)).toBe(1);
  });

  it("is refused at startup when it is not a count, or not said, only with the built-in sign-in", () => {
    const refusal = /TRUST_PROXY_HOPS must be the number of proxies in front of the backend, 0 for none/;
    const required = /TRUST_PROXY_HOPS is required when AUTH_DRIVER=builtin/;
    const problems = (env: NodeJS.ProcessEnv) => {
      try {
        validateRuntimeConfiguration(env);
        return "";
      } catch (error) {
        return (error as Error).message;
      }
    };
    for (const value of ["-1", "two", "1.5", "1 2", "true", "100"]) {
      expect(problems({ ...validProduction, AUTH_DRIVER: "builtin", TRUST_PROXY_HOPS: value }), value).toMatch(refusal);
      expect(problems({ ...validProduction, TRUST_PROXY_HOPS: value }), value).toBe("");
    }
    // Assuming one proxy where there is none lets a caller choose its network.
    for (const value of [undefined, "", " "]) {
      for (const NODE_ENV of ["production", "development"] as const) {
        expect(problems({ ...validProduction, NODE_ENV, AUTH_DRIVER: "builtin", TRUST_PROXY_HOPS: value }), String(value)).toMatch(required);
      }
      expect(problems({ ...validProduction, TRUST_PROXY_HOPS: value }), String(value)).toBe("");
    }
    for (const value of ["0", "1", "3"]) {
      expect(problems({ ...validProduction, AUTH_DRIVER: "builtin", TRUST_PROXY_HOPS: value }), value).not.toMatch(/TRUST_PROXY_HOPS/);
    }
  });

  it("wants all of what Google and company logins need, only with the built-in sign-in", () => {
    const problems = (env: NodeJS.ProcessEnv) => {
      try {
        validateRuntimeConfiguration({ ...validProduction, NODE_ENV: "development", ...env });
        return "";
      } catch (error) {
        return (error as Error).message;
      }
    };
    const [id, secret] = [{ GOOGLE_SIGN_IN_OAUTH_CLIENT_ID: "a-client" }, { GOOGLE_SIGN_IN_OAUTH_CLIENT_SECRET: "a-secret" }];
    const builtin = { AUTH_DRIVER: "builtin" };
    expect(problems({ ...builtin, ...id })).toMatch(/GOOGLE_SIGN_IN_OAUTH_CLIENT_SECRET is required with/);
    expect(problems({ ...builtin, ...secret })).toMatch(/GOOGLE_SIGN_IN_OAUTH_CLIENT_ID is required with/);
    expect(problems(id)).toBe("");
    expect(problems({ ...builtin, ...id, ...secret })).not.toMatch(/GOOGLE|API_PUBLIC_URL/);
    for (const provider of [{ ...id, ...secret }, { SSO_ENABLED: "true" }]) {
      expect(problems({ ...builtin, ...provider, API_PUBLIC_URL: "" })).toMatch(/API_PUBLIC_URL is required for Google sign-in and single sign-on/);
    }
    expect(problems({ ...builtin, API_PUBLIC_URL: "" })).not.toMatch(/API_PUBLIC_URL/);
  });
});

describe("runtime authentication configuration", () => {
  it("accepts a complete production configuration", () => {
    expect(() => validateRuntimeConfiguration(validProduction)).not.toThrow();
  });

  it("rejects insecure production callback configuration", () => {
    expect(() =>
      validateRuntimeConfiguration({
        ...validProduction,
        FRONTEND_URL: "http://app.example.test",
        API_PUBLIC_URL: "http://app.example.test/api",
      }),
    ).toThrow(/FRONTEND_URL must use https in production/);
  });

  // MIKE-BACKEND-2: the backend image defaults NODE_ENV=production, so a bare
  // `docker run` with no public URLs dies here. The message must name the
  // variables AND the switch a local run actually needs.
  it("tells a local run of the production image how to proceed", () => {
    expect(() =>
      validateRuntimeConfiguration({
        ...validProduction,
        FRONTEND_URL: undefined,
        API_PUBLIC_URL: undefined,
      }),
    ).toThrow(
      /FRONTEND_URL is required in production\n- API_PUBLIC_URL is required in production\n\n.*set NODE_ENV=development/s,
    );
  });

  it("does not suggest NODE_ENV when only non-production settings are wrong", () => {
    expect(() =>
      validateRuntimeConfiguration({
        ...validProduction,
        SUPABASE_SECRET_KEY: undefined,
      }),
    ).toThrow(/^(?![\s\S]*NODE_ENV)[\s\S]*SUPABASE_SECRET_KEY is required$/);
  });

  it("does not weaken the https rule for production URLs", () => {
    expect(() =>
      validateRuntimeConfiguration({
        ...validProduction,
        FRONTEND_URL: "http://localhost:3000",
        API_PUBLIC_URL: "http://localhost:3000/api",
      }),
    ).toThrow(/FRONTEND_URL must use https in production/);
  });

  it("accepts local http URLs outside production", () => {
    expect(() =>
      validateRuntimeConfiguration({
        ...validProduction,
        NODE_ENV: "development",
        FRONTEND_URL: "http://localhost:3000",
        API_PUBLIC_URL: "http://localhost:3000/api",
      }),
    ).not.toThrow();
  });

  it("requires a handoff encryption secret when Word auth is enabled", () => {
    expect(() =>
      validateRuntimeConfiguration({
        ...validProduction,
        WORD_ADDIN_URL: "https://word.example.test",
      }),
    ).toThrow(/AUTH_HANDOFF_ENCRYPTION_SECRET/);
  });

  it("rejects the .env.example placeholder download and key-encryption secrets", () => {
    expect(() =>
      validateRuntimeConfiguration({
        ...validProduction,
        DOWNLOAD_SIGNING_SECRET: "replace-with-a-random-32-byte-hex-string",
        USER_API_KEYS_ENCRYPTION_SECRET: "your-long-random-secret",
      }),
    ).toThrow(/DOWNLOAD_SIGNING_SECRET[\s\S]*USER_API_KEYS_ENCRYPTION_SECRET/s);
  });

  it("rejects real secrets that are too short to be meaningful", () => {
    expect(() =>
      validateRuntimeConfiguration({
        ...validProduction,
        DOWNLOAD_SIGNING_SECRET: "too-short",
        USER_API_KEYS_ENCRYPTION_SECRET: "also-short",
      }),
    ).toThrow(/DOWNLOAD_SIGNING_SECRET[\s\S]*USER_API_KEYS_ENCRYPTION_SECRET/s);
  });

  describe.each([
    "DOWNLOAD_SIGNING_SECRET",
    "USER_API_KEYS_ENCRYPTION_SECRET",
  ])("%s", (name) => {
    it.each([" ", "\t\r\n", " ".repeat(32)])(
      "rejects a whitespace-only value %j",
      (value) => {
        expect(() =>
          validateRuntimeConfiguration({ ...validProduction, [name]: value }),
        ).toThrow(`${name} must contain at least 32 characters`);
      },
    );

    // Unset, the consumer fails closed on first use (no fallback key, no
    // plaintext), so a hosted deployment boots and then breaks downloads or
    // stored credentials. Production refuses that at boot instead.
    it.each([undefined, ""])("is required in production (%j)", (value) => {
      expect(() =>
        validateRuntimeConfiguration({ ...validProduction, [name]: value }),
      ).toThrow(`${name} is required in production`);
    });

    it.each([undefined, ""])(
      "may be absent outside production (%j)",
      (value) => {
        expect(() =>
          validateRuntimeConfiguration({
            ...validProduction,
            NODE_ENV: "development",
            [name]: value,
          }),
        ).not.toThrow();
      },
    );

    it("accepts a value at the minimum length", () => {
      expect(() =>
        validateRuntimeConfiguration({
          ...validProduction,
          [name]: "a".repeat(32),
        }),
      ).not.toThrow();
    });
  });

  it.each([
    ["SUPABASE_SECRET_KEY", { SUPABASE_SECRET_KEY: SUPABASE_DEMO_SERVICE_ROLE_KEY }],
    ["SUPABASE_PUBLISHABLE_KEY", { SUPABASE_PUBLISHABLE_KEY: SUPABASE_DEMO_ANON_KEY }],
    [
      "SUPABASE_ANON_KEY",
      { SUPABASE_PUBLISHABLE_KEY: undefined, SUPABASE_ANON_KEY: SUPABASE_DEMO_ANON_KEY },
    ],
  ])("rejects the published Supabase demo key in %s in production", (name, keys) => {
    let message = "";
    try {
      validateRuntimeConfiguration({ ...validProduction, ...keys });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain(`${name} is a published Supabase demo key`);
    // Name the variable, never echo the credential.
    expect(message).not.toContain("eyJ");
  });

  // A development stack whose public URLs are not loopback is reachable by
  // others, and so is its Supabase gateway: the demo keys would let anyone
  // sign a service_role token. NODE_ENV alone must not be the switch.
  describe("demo keys outside production", () => {
    const development = (overrides: NodeJS.ProcessEnv) => ({
      NODE_ENV: "development",
      FRONTEND_URL: "http://localhost:3000",
      API_PUBLIC_URL: "http://localhost:3000/api",
      SUPABASE_URL: "http://gateway:8001",
      SUPABASE_PUBLISHABLE_KEY: SUPABASE_DEMO_ANON_KEY,
      SUPABASE_SECRET_KEY: SUPABASE_DEMO_SERVICE_ROLE_KEY,
      ...overrides,
    });

    it.each([
      ["FRONTEND_URL", { FRONTEND_URL: "https://mike.firm.example" }],
      ["FRONTEND_URL", { FRONTEND_URL: "http://192.168.1.20:3000" }],
      ["API_PUBLIC_URL", { API_PUBLIC_URL: "http://203.0.113.7:3000/api" }],
    ])("refuses them when %s is not loopback", (publicName, overrides) => {
      let message = "";
      try {
        validateRuntimeConfiguration(development(overrides));
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toContain("SUPABASE_SECRET_KEY is a published Supabase demo key");
      expect(message).toContain("SUPABASE_PUBLISHABLE_KEY is a published Supabase demo key");
      expect(message).toContain(`${publicName} is not a loopback address`);
      expect(message).toContain("npm run setup:secrets");
      expect(message).not.toContain("eyJ");
    });

    it.each([
      "http://localhost:3000",
      "http://127.0.0.1:3000",
      "http://[::1]:3000",
    ])("accepts them while the app is served at %s", (url) => {
      expect(() =>
        validateRuntimeConfiguration(
          development({ FRONTEND_URL: url, API_PUBLIC_URL: `${url}/api` }),
        ),
      ).not.toThrow();
    });

    it("accepts a public development deployment with its own keys", () => {
      expect(() =>
        validateRuntimeConfiguration(
          development({
            FRONTEND_URL: "https://mike.firm.example",
            API_PUBLIC_URL: "https://mike.firm.example/api",
            SUPABASE_PUBLISHABLE_KEY: "per-install-anon-key",
            SUPABASE_SECRET_KEY: "per-install-service-role-key",
          }),
        ),
      ).not.toThrow();
    });
  });

  // `supabase start` (the e2e and local-development stack): NODE_ENV defaults
  // to development, it uses the demo keys, and the two app secrets are
  // optional. That local stack must keep booting.
  it("still boots the default local Supabase CLI configuration", () => {
    expect(() =>
      validateRuntimeConfiguration({
        NODE_ENV: "development",
        FRONTEND_URL: "http://localhost:3000",
        API_PUBLIC_URL: "http://localhost:3000/api",
        SUPABASE_URL: "http://gateway:8000",
        SUPABASE_PUBLISHABLE_KEY: SUPABASE_DEMO_ANON_KEY,
        SUPABASE_SECRET_KEY: SUPABASE_DEMO_SERVICE_ROLE_KEY,
      }),
    ).not.toThrow();
  });

  // The compose stack's object store falls back to RustFS's published default
  // secret. Once browsers reach it anywhere but loopback (a public
  // R2_PUBLIC_ENDPOINT_URL), anyone could sign S3 requests as its root user.
  describe("RustFS default storage secret", () => {
    const compose = (overrides: NodeJS.ProcessEnv) => ({
      NODE_ENV: "development",
      SUPABASE_URL: "http://gateway:8000",
      SUPABASE_PUBLISHABLE_KEY: SUPABASE_DEMO_ANON_KEY,
      SUPABASE_SECRET_KEY: SUPABASE_DEMO_SERVICE_ROLE_KEY,
      R2_ENDPOINT_URL: "http://storage:9000",
      R2_ACCESS_KEY_ID: "rustfsadmin",
      R2_SECRET_ACCESS_KEY: "rustfsadmin",
      ...overrides,
    });

    it.each([
      "https://storage.firm.example",
      "http://192.168.1.20:9000",
      "not a url",
    ])("refuses it with public storage %s", (endpoint) => {
      expect(() =>
        validateRuntimeConfiguration(
          compose({ R2_PUBLIC_ENDPOINT_URL: endpoint }),
        ),
      ).toThrow(/R2_SECRET_ACCESS_KEY is RustFS's published default/);
    });

    it("names the setting in use", () => {
      expect(() =>
        validateRuntimeConfiguration(
          compose({ S3_PUBLIC_ENDPOINT_URL: "https://storage.firm.example", S3_SECRET_ACCESS_KEY: "rustfsadmin" }),
        ),
      ).toThrow(/S3_SECRET_ACCESS_KEY is RustFS's published default/);
    });

    it("refuses it without a public endpoint when the internal one is not loopback", () => {
      expect(() => validateRuntimeConfiguration(compose({}))).toThrow(
        /R2_SECRET_ACCESS_KEY/,
      );
    });

    it.each([
      ["http://localhost:9000", "rustfsadmin"],
      ["http://127.0.0.1:9000", "rustfsadmin"],
      ["http://[::1]:9000", "rustfsadmin"],
      ["https://storage.firm.example", "a-generated-per-install-secret"],
    ])("boots with public storage %s and secret %s", (endpoint, secret) => {
      expect(() =>
        validateRuntimeConfiguration(
          compose({ R2_PUBLIC_ENDPOINT_URL: endpoint, R2_SECRET_ACCESS_KEY: secret }),
        ),
      ).not.toThrow();
    });
  });

  it("accepts the legacy anon key name for the user-session client", () => {
    expect(() =>
      validateRuntimeConfiguration({
        ...validProduction,
        SUPABASE_PUBLISHABLE_KEY: undefined,
        SUPABASE_ANON_KEY: "legacy-anon-key",
      }),
    ).not.toThrow();
  });
});

describe("worker configuration", () => {
  it("accepts what the API has, and asks for nothing only the API uses", () => {
    expect(() => validateWorkerConfiguration({ NODE_ENV: "production", SUPABASE_URL: "http://gateway:8000" })).not.toThrow();
  });

  it.each([
    [undefined, "missing"],
    ["  ", "missing"],
    ["project.supabase.co", "malformed"],
    ["ftp://project.supabase.co", "malformed"],
  ])("rejects SUPABASE_URL %j as %s, without the value", (url, reason) => {
    let thrown: any;
    try {
      validateWorkerConfiguration({ SUPABASE_URL: url });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({
      code: "configuration_invalid",
      configurationFields: ["SUPABASE_URL"],
      configurationReasons: { SUPABASE_URL: reason },
    });
    if (url?.trim()) expect(thrown.message).not.toContain(url);
  });
});

describe("LLM_PROVIDER_DATA_RETENTION", () => {
  it.each(["deny", "allow", "ALLOW", ""])("accepts %j", (value) => {
    expect(() =>
      validateRuntimeConfiguration({
        ...validProduction,
        LLM_PROVIDER_DATA_RETENTION: value,
      }),
    ).not.toThrow();
  });

  it("rejects a value that is neither deny nor allow", () => {
    expect(() =>
      validateRuntimeConfiguration({
        ...validProduction,
        LLM_PROVIDER_DATA_RETENTION: "off",
      }),
    ).toThrow(/LLM_PROVIDER_DATA_RETENTION must be "deny" \(the default\) or "allow"/);
  });
});

describe("upload-session rate-limit configuration", () => {
  it("uses safe defaults when overrides are absent or invalid", () => {
    expect(
      uploadSessionRateLimitConfiguration({
        RATE_LIMIT_UPLOAD_SESSION_MUTATION_MAX: "0",
        RATE_LIMIT_UPLOAD_SESSION_POLL_MAX: "not-a-number",
      }),
    ).toEqual({
      mutationWindowMinutes: 15,
      mutationMax: 300,
      pollingWindowMinutes: 15,
      pollingMax: 3_000,
      sessionCreationMaxPerHour: 50,
    });
  });

  it("accepts positive environment overrides", () => {
    expect(
      uploadSessionRateLimitConfiguration({
        RATE_LIMIT_UPLOAD_SESSION_MUTATION_WINDOW_MINUTES: "10",
        RATE_LIMIT_UPLOAD_SESSION_MUTATION_MAX: "900",
        RATE_LIMIT_UPLOAD_SESSION_POLL_WINDOW_MINUTES: "20",
        RATE_LIMIT_UPLOAD_SESSION_POLL_MAX: "6000",
        RATE_LIMIT_UPLOAD_SESSION_CREATE_MAX_PER_HOUR: "250",
      }),
    ).toEqual({
      mutationWindowMinutes: 10,
      mutationMax: 900,
      pollingWindowMinutes: 20,
      pollingMax: 6_000,
      sessionCreationMaxPerHour: 250,
    });
  });

  it("clamps an hourly creation limit the database cannot represent", () => {
    expect(
      uploadSessionRateLimitConfiguration({
        RATE_LIMIT_UPLOAD_SESSION_CREATE_MAX_PER_HOUR: "9999999999",
      }).sessionCreationMaxPerHour,
    ).toBe(1_000_000);
  });
});

describe("upload-processing configuration", () => {
  it("uses an eight-job pool with at most two active jobs per user by default", () => {
    expect(uploadProcessingConfiguration({})).toEqual({
      concurrency: 8,
      maxRunningPerUser: 2,
    });
  });

  it("accepts positive overrides and keeps the per-user cap within the pool", () => {
    expect(
      uploadProcessingConfiguration({
        UPLOAD_PROCESSING_CONCURRENCY: "8",
        UPLOAD_PROCESSING_MAX_RUNNING_PER_USER: "20",
      }),
    ).toEqual({
      concurrency: 8,
      maxRunningPerUser: 8,
    });
  });

  it("bounds accidental oversized pools", () => {
    expect(
      uploadProcessingConfiguration({
        UPLOAD_PROCESSING_CONCURRENCY: "1000",
      }),
    ).toEqual({
      concurrency: 64,
      maxRunningPerUser: 2,
    });
  });
});

describe("upload worker deadlines", () => {
  it("uses two-minute conversions and a fifteen-minute job budget by default", () => {
    expect(uploadConversionTimeoutMs({})).toBe(120_000);
    expect(uploadJobWallClockMs({})).toBe(900_000);
  });

  it("accepts overrides inside the supported range", () => {
    expect(
      uploadConversionTimeoutMs({ UPLOAD_CONVERT_TIMEOUT_MS: "45000" }),
    ).toBe(45_000);
    expect(uploadJobWallClockMs({ UPLOAD_JOB_WALL_CLOCK_MS: "300000" })).toBe(
      300_000,
    );
  });

  it("clamps overrides that would disable or never reach the deadline", () => {
    expect(uploadConversionTimeoutMs({ UPLOAD_CONVERT_TIMEOUT_MS: "1" })).toBe(
      10_000,
    );
    expect(
      uploadConversionTimeoutMs({ UPLOAD_CONVERT_TIMEOUT_MS: "9999999" }),
    ).toBe(600_000);
    expect(uploadJobWallClockMs({ UPLOAD_JOB_WALL_CLOCK_MS: "1" })).toBe(
      60_000,
    );
    expect(
      uploadJobWallClockMs({ UPLOAD_JOB_WALL_CLOCK_MS: "9999999999" }),
    ).toBe(3_600_000);
  });

  it("falls back to the defaults for unparseable values", () => {
    expect(
      uploadConversionTimeoutMs({ UPLOAD_CONVERT_TIMEOUT_MS: "soon" }),
    ).toBe(120_000);
    expect(uploadJobWallClockMs({ UPLOAD_JOB_WALL_CLOCK_MS: "-5" })).toBe(
      900_000,
    );
  });
});

it("identifies invalid configuration fields without sending their values", () => {
  let failure: unknown;
  try {
    validateRuntimeConfiguration({
      NODE_ENV: "production",
      SUPABASE_URL: "PRIVATE_URL",
      SUPABASE_SECRET_KEY: "PRIVATE_KEY",
    });
  } catch (error) {
    failure = error;
  }
  const event = diagnosticEvent({ tags: diagnosticErrorTags(failure) });
  expect(event.tags).toEqual({
    failure_code: "configuration_invalid",
    configuration_fields:
      "API_PUBLIC_URL,DOWNLOAD_SIGNING_SECRET,FRONTEND_URL,SUPABASE_PUBLISHABLE_KEY,SUPABASE_URL,USER_API_KEYS_ENCRYPTION_SECRET",
    configuration_reasons:
      "API_PUBLIC_URL:missing,DOWNLOAD_SIGNING_SECRET:missing,FRONTEND_URL:missing,SUPABASE_PUBLISHABLE_KEY:missing,SUPABASE_URL:malformed,USER_API_KEYS_ENCRYPTION_SECRET:missing",
  });
  expect(JSON.stringify(event)).not.toContain("PRIVATE");
});

// MIKE-FRONTEND-28/3D/2Z: the compose default R2_PUBLIC_ENDPOINT_URL
// (http://localhost:9000) on an install opened from a real host made every
// browser upload fail with "Failed to fetch" and nothing at boot said why.
describe("storagePublicEndpointWarnings", () => {
  const at = (frontend: string, publicEndpoint: string, internal = "http://storage:9000") =>
    storagePublicEndpointWarnings({
      FRONTEND_URL: frontend,
      R2_PUBLIC_ENDPOINT_URL: publicEndpoint,
      R2_ENDPOINT_URL: internal,
    } as NodeJS.ProcessEnv);

  it.each([
    ["https://mike.firm.example", "http://localhost:9000", /loopback/],
    ["http://192.168.1.20:3000", "http://127.0.0.1:9000", /loopback/],
    ["https://mike.firm.example", "", /internal service name/],
    ["https://mike.firm.example", "http://storage.firm.example:9000", /mixed content/],
  ])("warns for FRONTEND_URL %s with public storage %s", (frontend, endpoint, reason) => {
    const warnings = at(frontend, endpoint);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(reason);
  });

  it.each([
    ["http://localhost:3000", "http://localhost:9000"],
    ["https://mike.firm.example", "https://storage.firm.example"],
    ["https://mike.firm.example", "https://mike.firm.example"],
  ])("is quiet for FRONTEND_URL %s with public storage %s", (frontend, endpoint) => {
    expect(at(frontend, endpoint)).toEqual([]);
  });

  it("is quiet when another driver keeps the files", () => {
    expect(
      storagePublicEndpointWarnings({
        STORAGE_DRIVER: "azure",
        FRONTEND_URL: "https://mike.firm.example",
        S3_PUBLIC_ENDPOINT_URL: "http://localhost:9000",
      } as NodeJS.ProcessEnv),
    ).toEqual([]);
  });
});

// MIKE-BACKEND-EC/EE: an image without util-linux booted cleanly, then every
// text extraction and DOCX upload failed with a bare spawn ENOENT.
describe("extractionLauncherWarnings", () => {
  const empty = mkdtempSync(path.join(tmpdir(), "mike-path-empty-"));
  const withLauncher = mkdtempSync(path.join(tmpdir(), "mike-path-prlimit-"));
  writeFileSync(path.join(withLauncher, "prlimit"), "#!/bin/sh\n");
  chmodSync(path.join(withLauncher, "prlimit"), 0o755);
  afterAll(() => {
    rmSync(empty, { recursive: true, force: true });
    rmSync(withLauncher, { recursive: true, force: true });
  });
  const env = (PATH: string, isolation = "on") =>
    ({ PATH, EXTRACTION_ISOLATION: isolation }) as NodeJS.ProcessEnv;

  it("warns once on Linux when prlimit is not on PATH", () => {
    const warnings = extractionLauncherWarnings(env(empty), "linux", 1000);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/prlimit.*util-linux/s);
  });

  it("is quiet when an executable prlimit is on PATH", () => {
    expect(extractionLauncherWarnings(env(`${empty}${path.delimiter}${withLauncher}`), "linux", 1000)).toEqual([]);
  });

  it("is quiet off Linux, where the parser is not launched through prlimit", () => {
    expect(extractionLauncherWarnings(env(empty), "darwin", 1000)).toEqual([]);
  });

  it("is quiet when parser isolation is off", () => {
    expect(extractionLauncherWarnings(env(empty, "off"), "linux", 0)).toEqual([]);
  });
  describe("the parser's own user", () => {
    const onPath = `${empty}${path.delimiter}${withLauncher}`;
    const withUser = (id: string) => ({ ...env(onPath), EXTRACTION_USER_ID: id }) as NodeJS.ProcessEnv;

    it("warns when the backend runs as root and the parser would too", () => {
      const warnings = extractionLauncherWarnings(env(onPath), "linux", 0);
      expect(warnings).toEqual([expect.stringMatching(/runs as root.*EXTRACTION_USER_ID/s)]);
    });

    it("is quiet when a root backend starts the parser as another user", () => {
      expect(extractionLauncherWarnings(withUser("10001"), "linux", 0)).toEqual([]);
    });

    it("treats an id too large for the operating system as no parser user", () => {
      expect(extractionLauncherWarnings(withUser("2147483647"), "linux", 0)).toEqual([]);
      expect(extractionLauncherWarnings(withUser("4294967296"), "linux", 0)).toEqual(
        extractionLauncherWarnings(withUser("not-a-number"), "linux", 0),
      );
      expect(extractionLauncherWarnings(withUser("4294967296"), "linux", 0)).not.toEqual([]);
    });

    it("warns that extraction will fail when a backend that is neither root nor in the image is given a parser user", () => {
      const warnings = extractionLauncherWarnings(withUser("10001"), "linux", 1000);
      expect(warnings).toEqual([expect.stringMatching(/neither root nor has the backend image's helper.*will fail/s)]);
    });

    describe("in the backend image, which runs the backend as its own user", () => {
      const image = (id = "10001") => ({ ...withUser(id), MIKE_PARSER_HELPER: "/usr/local/libexec/mike-as-parser", SOFFICE_JAIL_DIR: "/opt/mike-soffice-jail" }) as NodeJS.ProcessEnv;

      it("is quiet when the helper can switch to the parser user", () => {
        const check = vi.fn(() => null);
        expect(extractionLauncherWarnings(image(), "linux", 10002, check)).toEqual([]);
        expect(check).toHaveBeenCalledWith("/usr/local/libexec/mike-as-parser", 10001);
      });

      it("says why the helper cannot switch, and that parsing and conversion will fail", () => {
        const check = () => "mike-as-parser: the container runs with no-new-privileges, so this setuid helper has no privilege.";
        const warnings = extractionLauncherWarnings(image(), "linux", 10002, check);
        expect(warnings).toEqual([expect.stringMatching(/cannot start the document parser or LibreOffice as user 10001.*will fail: mike-as-parser: the container runs with no-new-privileges/s)]);
      });

      it("warns when the image is run as root, without asking the helper", () => {
        const check = vi.fn(() => "unused");
        const warnings = extractionLauncherWarnings(image(), "linux", 0, check);
        expect(warnings).toEqual([expect.stringMatching(/backend runs as root.*mike-backend/s)]);
        expect(check).not.toHaveBeenCalled();
      });

      it("warns when the image is run as the parser user", () => {
        const warnings = extractionLauncherWarnings(image(), "linux", 10001, () => null);
        expect(warnings).toEqual([expect.stringMatching(/runs as the parser user.*could read the backend's secrets/s)]);
      });
    });

    it.each(["0", "root", "-5", "10001x"])("rejects %s as the parser user", (id) => {
      const warnings = extractionLauncherWarnings(withUser(id), "linux", 0);
      expect(warnings).toEqual([expect.stringMatching(/must be the numeric id of a user other than root/)]);
    });

    it("warns when a LibreOffice jail is named but cannot be used", () => {
      const jailed = (id?: string) => ({ ...env(onPath), SOFFICE_JAIL_DIR: "/opt/jail", ...(id ? { EXTRACTION_USER_ID: id } : {}) }) as NodeJS.ProcessEnv;
      expect(extractionLauncherWarnings(jailed("10001"), "linux", 0)).toEqual([]);
      expect(extractionLauncherWarnings(jailed(), "linux", 1000)).toEqual([expect.stringMatching(/SOFFICE_JAIL_DIR is set/)]);
      expect(extractionLauncherWarnings(jailed(), "darwin", 501)).toEqual([]);
    });

    it("is quiet on Windows, where processes have no user ids", () => {
      expect(extractionLauncherWarnings(env(empty), "win32", null)).toEqual([]);
    });
  });
});
