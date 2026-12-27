import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import * as Sentry from "@sentry/node";
import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isReported,
  reportError,
  resetSentryForTests,
  scrubEvent,
} from "../observability/sentry";
import { diagnosticEvent } from "../observability/sentryPrivacy";
import { validateRuntimeConfiguration } from "../runtimeConfig";
import {
  closeHttpServer,
  createBootReportMarker,
  createShutdown,
  failBoot,
  listenOrFail,
  type LifecycleEffects,
} from "../processLifecycle";

function fakeEffects() {
  return {
    report: vi.fn<LifecycleEffects["report"]>(() => null),
    logError: vi.fn<LifecycleEffects["logError"]>(),
    logInfo: vi.fn<LifecycleEffects["logInfo"]>(),
    flush: vi.fn<LifecycleEffects["flush"]>(async () => {}),
    exit: vi.fn<LifecycleEffects["exit"]>(),
  } satisfies LifecycleEffects;
}

afterEach(async () => {
  await Sentry.close();
});

describe("failBoot (MIKE-BACKEND-2 / -3)", () => {
  // One failed boot used to arrive as two issues: the explicit fatal report
  // and a console-bridge copy of the logged message string. Runs the real
  // console integration and beforeSend so the dedupe is exercised end to end.
  it("sends exactly one event for one failed boot", async () => {
    const events: Sentry.Event[] = [];
    resetSentryForTests("community");
    Sentry.init({
      dsn: "https://test@sentry.invalid/1",
      defaultIntegrations: false,
      integrations: [Sentry.captureConsoleIntegration({ levels: ["error"] })],
      beforeSend: scrubEvent,
      transport: () => ({
        send: async (envelope) => {
          for (const [header, payload] of envelope[1]) {
            if (header.type === "event") events.push(payload as Sentry.Event);
          }
          return { statusCode: 200 };
        },
        flush: async () => true,
      }),
    });
    const exit = vi.fn();
    const failure = Object.assign(
      new Error("Backend authentication configuration is invalid"),
      { code: "configuration_invalid" },
    );

    await failBoot(failure, "runtime-config", {
      // reportError marks the error as sent (tracking is not initialised via
      // initSentry here, so the capture itself goes through the SDK directly).
      report: (error, context) => {
        reportError(error, context);
        return Sentry.captureException(error);
      },
      logError: (...args) => console.error(...args),
      logInfo: () => {},
      flush: async () => {
        await Sentry.flush(2000);
      },
      exit,
    });

    expect(exit).toHaveBeenCalledWith(1);
    expect(events).toHaveLength(1);
    expect(events[0]?.logger).not.toBe("console");
  });

  it("reports the failure as fatal with its boot stage before exiting", async () => {
    const effects = fakeEffects();
    const failure = new Error("bad key");
    await failBoot(failure, "manifest-key", effects);
    expect(effects.report).toHaveBeenCalledWith(failure, {
      tags: { component: "boot", stage: "manifest-key" },
      level: "fatal",
    });
    expect(effects.logError).toHaveBeenCalledWith(
      expect.any(String),
      failure,
    );
    expect(effects.exit).toHaveBeenCalledWith(1);
  });

  // MIKE-BACKEND-N: 54 "Failure in boot" events from a restart loop, none of
  // which said WHICH variable was wrong. Runs the real validator, failBoot,
  // beforeSend and the outbound privacy boundary: the event that leaves the
  // process must be titled by stage + code and carry the field NAMES only.
  it("says which configuration fields failed, and nothing else, through the real pipeline", async () => {
    const events: Record<string, unknown>[] = [];
    resetSentryForTests("community");
    Sentry.init({
      dsn: "https://test@sentry.invalid/1",
      defaultIntegrations: false,
      beforeSend: scrubEvent,
      transport: () => ({
        send: async (envelope) => {
          for (const [header, payload] of envelope[1]) {
            if (header.type === "event") events.push(diagnosticEvent(payload));
          }
          return { statusCode: 200 };
        },
        flush: async () => true,
      }),
    });
    let failure: unknown;
    try {
      validateRuntimeConfiguration({
        NODE_ENV: "production",
        SUPABASE_URL: "https://PRIVATE-HOST.supabase.co",
        SUPABASE_PUBLISHABLE_KEY: "PRIVATE_PUBLISHABLE",
        SUPABASE_SECRET_KEY: "PRIVATE_SECRET",
        DOWNLOAD_SIGNING_SECRET: "PRIVATE_DOWNLOAD_SIGNING_SECRET_0123456789",
        USER_API_KEYS_ENCRYPTION_SECRET: "PRIVATE_USER_API_KEYS_SECRET_0123456789",
        FRONTEND_URL: "http://PRIVATE-FRONTEND.example",
      });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);

    await failBoot(failure, "runtime-config", {
      report: (error, context) => {
        reportError(error, context);
        return Sentry.withScope((scope) => {
          scope.setLevel("fatal");
          for (const [key, value] of Object.entries(context?.tags ?? {})) {
            scope.setTag(key, value as string);
          }
          return Sentry.captureException(error);
        });
      },
      logError: () => {},
      logInfo: () => {},
      flush: async () => {
        await Sentry.flush(2000);
      },
      exit: () => {},
    });

    expect(events).toHaveLength(1);
    const event = events[0]!;
    expect(event.tags).toMatchObject({
      component: "boot",
      stage: "runtime-config",
      failure_code: "configuration_invalid",
      configuration_fields: "API_PUBLIC_URL,FRONTEND_URL",
    });
    expect(event.level).toBe("fatal");
    const exception = (event.exception as { values: { value: string }[] })
      .values[0]!;
    expect(exception.value).toBe(
      "Failure in boot / runtime-config / configuration_invalid",
    );
    expect(JSON.stringify(event)).not.toMatch(/PRIVATE|https in production/);
  });
});

// MIKE-BACKEND-5M: a backend that refuses to boot is
// restarted by its supervisor, and each restart is a new process with an
// empty in-memory Sentry budget, so one install with a placeholder secret
// sent a fatal event per restart. Each failBoot below stands for one boot.
describe("failBoot in a restart loop (MIKE-BACKEND-5M)", () => {
  const HOUR = 60 * 60_000;
  let dir: string;
  let clock: number;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "boot-report-marker-"));
    clock = Date.UTC(2026, 11, 1, 13, 0, 0);
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function configurationFailure(...fields: string[]) {
    return Object.assign(
      new Error(`Backend authentication configuration is invalid:\n- ${fields[0]} is still set to the .env.example placeholder`),
      { code: "configuration_invalid", configurationFields: fields },
    );
  }

  /** One boot: a new process, the same temp directory. */
  async function boot(failure: unknown, file = path.join(dir, "reports.json")) {
    const effects = {
      ...fakeEffects(),
      bootReports: createBootReportMarker({ file, now: () => clock }),
    };
    await failBoot(failure, "runtime-config", effects);
    return effects;
  }

  it("reports the first boot failure and records nothing but its identity", async () => {
    const failure = configurationFailure("USER_API_KEYS_ENCRYPTION_SECRET");
    const effects = await boot(failure);
    expect(effects.report).toHaveBeenCalledWith(failure, {
      tags: { component: "boot", stage: "runtime-config", boot_failure_count: 1 },
      level: "fatal",
    });
    expect(JSON.parse(readFileSync(path.join(dir, "reports.json"), "utf8"))).toEqual({
      "runtime-config|configuration_invalid|USER_API_KEYS_ENCRYPTION_SECRET": {
        reportedAt: clock,
        boots: 1,
      },
    });
  });

  it("does not report the same failure again within 24 hours, and still logs and exits 1", async () => {
    await boot(configurationFailure("USER_API_KEYS_ENCRYPTION_SECRET"));
    clock += 23 * HOUR;
    const failure = configurationFailure("USER_API_KEYS_ENCRYPTION_SECRET");
    const effects = await boot(failure);
    expect(effects.report).not.toHaveBeenCalled();
    expect(effects.logError).toHaveBeenCalledWith("Mike backend failed to start:", failure);
    expect(effects.flush).toHaveBeenCalledOnce();
    expect(effects.exit).toHaveBeenCalledWith(1);
    // Or the console bridge would file the log line as an event of its own.
    expect(isReported(failure)).toBe(true);
  });

  it("reports a failure that names a different set of fields", async () => {
    await boot(configurationFailure("USER_API_KEYS_ENCRYPTION_SECRET"));
    const both = await boot(
      configurationFailure("USER_API_KEYS_ENCRYPTION_SECRET", "DOWNLOAD_SIGNING_SECRET"),
    );
    expect(both.report).toHaveBeenCalledOnce();
    // The same two fields in another order are the same failure.
    const reordered = await boot(
      configurationFailure("DOWNLOAD_SIGNING_SECRET", "USER_API_KEYS_ENCRYPTION_SECRET"),
    );
    expect(reordered.report).not.toHaveBeenCalled();
  });

  it("reports the same failure again once 24 hours have passed", async () => {
    await boot(configurationFailure("USER_API_KEYS_ENCRYPTION_SECRET"));
    clock += 24 * HOUR;
    const effects = await boot(configurationFailure("USER_API_KEYS_ENCRYPTION_SECRET"));
    expect(effects.report).toHaveBeenCalledOnce();
    clock += HOUR;
    const repeat = await boot(configurationFailure("USER_API_KEYS_ENCRYPTION_SECRET"));
    expect(repeat.report).not.toHaveBeenCalled();
  });

  it("reports every boot when the temp directory cannot be written", async () => {
    const file = path.join(dir, "missing-directory", "reports.json");
    for (let attempt = 0; attempt < 2; attempt++) {
      const effects = await boot(configurationFailure("USER_API_KEYS_ENCRYPTION_SECRET"), file);
      expect(effects.report).toHaveBeenCalledOnce();
      expect(effects.exit).toHaveBeenCalledWith(1);
    }
  });

  it("reports when the marker is unreadable or dated in the future", async () => {
    const file = path.join(dir, "reports.json");
    writeFileSync(file, "not json");
    const unreadable = await boot(configurationFailure("USER_API_KEYS_ENCRYPTION_SECRET"));
    expect(unreadable.report).toHaveBeenCalledOnce();
    writeFileSync(
      file,
      JSON.stringify({
        "runtime-config|configuration_invalid|USER_API_KEYS_ENCRYPTION_SECRET": {
          reportedAt: clock + HOUR,
          boots: 3,
        },
      }),
    );
    const future = await boot(configurationFailure("USER_API_KEYS_ENCRYPTION_SECRET"));
    expect(future.report).toHaveBeenCalledOnce();
  });

  it("says how many boots in a row have failed when it reports again", async () => {
    const tags = (effects: Awaited<ReturnType<typeof boot>>) =>
      effects.report.mock.calls[0]?.[1]?.tags;
    for (let restart = 0; restart < 5; restart++) {
      await boot(configurationFailure("USER_API_KEYS_ENCRYPTION_SECRET"));
    }
    clock += 24 * HOUR;
    const nextDay = await boot(configurationFailure("USER_API_KEYS_ENCRYPTION_SECRET"));
    expect(tags(nextDay)).toMatchObject({ boot_failure_count: 6 });

    // A boot that fails another way, or one that succeeds, ends the run.
    const other = await boot(configurationFailure("DOWNLOAD_SIGNING_SECRET"));
    expect(tags(other)).toMatchObject({ boot_failure_count: 1 });
    clock += 24 * HOUR;
    const back = await boot(configurationFailure("USER_API_KEYS_ENCRYPTION_SECRET"));
    expect(tags(back)).toMatchObject({ boot_failure_count: 1 });

    createBootReportMarker({ file: path.join(dir, "reports.json"), now: () => clock }).succeeded();
    const afterSuccess = await boot(configurationFailure("USER_API_KEYS_ENCRYPTION_SECRET"));
    // Still inside the 24 hours of the last report: counted, not reported.
    expect(afterSuccess.report).not.toHaveBeenCalled();
    clock += 24 * HOUR;
    const reported = await boot(configurationFailure("USER_API_KEYS_ENCRYPTION_SECRET"));
    expect(tags(reported)).toMatchObject({ boot_failure_count: 2 });
  });

  it("leaves the count out when the temp directory cannot be written", async () => {
    const effects = await boot(
      configurationFailure("USER_API_KEYS_ENCRYPTION_SECRET"),
      path.join(dir, "missing-directory", "reports.json"),
    );
    expect(effects.report).toHaveBeenCalledWith(expect.anything(), {
      tags: { component: "boot", stage: "runtime-config" },
      level: "fatal",
    });
  });

  it("a boot that reaches listening ends the run without creating the marker", async () => {
    const file = path.join(dir, "reports.json");
    const effects = {
      ...fakeEffects(),
      bootReports: createBootReportMarker({ file, now: () => clock }),
    };
    const server = listenOrFail(express(), 0, () => {}, effects);
    await vi.waitFor(() => expect(server.listening).toBe(true));
    await new Promise((resolve) => server.close(resolve));
    expect(() => readFileSync(file)).toThrow();
  });

  it("always reports a failure that has no code to compare", async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const effects = await boot(new Error("bad key"));
      expect(effects.report).toHaveBeenCalledOnce();
    }
  });

  describe("two installs sharing one OS temp directory", () => {
    const tempDirEnv = ["TMPDIR", "TMP", "TEMP"] as const;
    let cwd: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      for (const name of tempDirEnv) vi.stubEnv(name, dir);
      cwd = vi.spyOn(process, "cwd");
    });
    afterEach(() => {
      cwd.mockRestore();
      vi.unstubAllEnvs();
    });

    /** One boot of the install checked out at `installDir`, default marker. */
    async function bootInstall(installDir: string, failure: unknown) {
      cwd.mockReturnValue(installDir);
      const effects = {
        ...fakeEffects(),
        bootReports: createBootReportMarker({ now: () => clock }),
      };
      await failBoot(failure, "runtime-config", effects);
      return effects;
    }

    it("does not let one install suppress another's first report", async () => {
      const first = await bootInstall(
        "/srv/mike-a/backend",
        configurationFailure("USER_API_KEYS_ENCRYPTION_SECRET"),
      );
      const second = await bootInstall(
        "/srv/mike-b/backend",
        configurationFailure("USER_API_KEYS_ENCRYPTION_SECRET"),
      );
      expect(first.report).toHaveBeenCalledOnce();
      expect(second.report).toHaveBeenCalledOnce();
      expect(second.report.mock.calls[0]?.[1]?.tags).toMatchObject({
        boot_failure_count: 1,
      });
    });

    it("still reports each install's repeat once a day", async () => {
      await bootInstall("/srv/mike-a/backend", configurationFailure("USER_API_KEYS_ENCRYPTION_SECRET"));
      await bootInstall("/srv/mike-b/backend", configurationFailure("USER_API_KEYS_ENCRYPTION_SECRET"));
      clock += HOUR;
      const repeatA = await bootInstall(
        "/srv/mike-a/backend",
        configurationFailure("USER_API_KEYS_ENCRYPTION_SECRET"),
      );
      const repeatB = await bootInstall(
        "/srv/mike-b/backend",
        configurationFailure("USER_API_KEYS_ENCRYPTION_SECRET"),
      );
      expect(repeatA.report).not.toHaveBeenCalled();
      expect(repeatB.report).not.toHaveBeenCalled();
    });

    it("names its marker by a hash, never by the install path or anything else about it", async () => {
      await bootInstall("/srv/mike-a/backend", configurationFailure("USER_API_KEYS_ENCRYPTION_SECRET"));
      const markers = readdirSync(dir);
      expect(markers).toHaveLength(1);
      expect(markers[0]).toMatch(/^mike-backend-boot-failure-reports-[0-9a-f]{16}\.json$/);
      const content = readFileSync(path.join(dir, markers[0]!), "utf8");
      expect(content).not.toMatch(/srv|mike-a/);
    });

    it("keeps reporting when an interrupted earlier write left a draft behind", async () => {
      await bootInstall("/srv/mike-a/backend", configurationFailure("USER_API_KEYS_ENCRYPTION_SECRET"));
      const [marker] = readdirSync(dir);
      // A container's backend is always pid 1, so a pid-named draft that a
      // crash left behind would block every later write.
      writeFileSync(path.join(dir, `${marker}.${process.pid}.tmp`), "");
      clock += 24 * HOUR;
      await bootInstall("/srv/mike-a/backend", configurationFailure("USER_API_KEYS_ENCRYPTION_SECRET"));
      clock += HOUR;
      const repeat = await bootInstall(
        "/srv/mike-a/backend",
        configurationFailure("USER_API_KEYS_ENCRYPTION_SECRET"),
      );
      expect(repeat.report).not.toHaveBeenCalled();
    });
  });
});

describe("listenOrFail (MIKE-BACKEND-7 root cause)", () => {
  it("fails the boot instead of reporting 'running' when the port is taken", async () => {
    const holder = http.createServer();
    await new Promise<void>((resolve) => holder.listen(0, resolve));
    const port = (holder.address() as AddressInfo).port;
    const effects = fakeEffects();
    const onListening = vi.fn();
    try {
      const server = listenOrFail(express(), port, onListening, effects);
      await vi.waitFor(() => expect(effects.exit).toHaveBeenCalledWith(1));
      expect(onListening).not.toHaveBeenCalled();
      expect(effects.report).toHaveBeenCalledWith(
        expect.objectContaining({ code: "EADDRINUSE" }),
        { tags: { component: "boot", stage: "listen" }, level: "fatal" },
      );
      expect(server.listening).toBe(false);
    } finally {
      await new Promise((resolve) => holder.close(resolve));
    }
  });

  it("calls back once the port is bound", async () => {
    const effects = fakeEffects();
    const onListening = vi.fn();
    const server = listenOrFail(express(), 0, onListening, effects);
    await vi.waitFor(() => expect(onListening).toHaveBeenCalledOnce());
    expect(effects.exit).not.toHaveBeenCalled();
    await new Promise((resolve) => server.close(resolve));
  });

  it("binds only to the requested host for the desktop local stack", async () => {
    const effects = fakeEffects();
    const onListening = vi.fn();
    const server = listenOrFail(express(), 0, onListening, effects, "127.0.0.1");
    try {
      await vi.waitFor(() => expect(onListening).toHaveBeenCalledOnce());
      expect((server.address() as AddressInfo).address).toBe("127.0.0.1");
      expect(effects.exit).not.toHaveBeenCalled();
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe("graceful shutdown (MIKE-BACKEND-7)", () => {
  it("treats a server that never bound its port as already closed", async () => {
    const neverListened = http.createServer();
    await expect(closeHttpServer(neverListened)).resolves.toBeUndefined();

    const effects = fakeEffects();
    const shutdown = createShutdown({
      closeServer: () => closeHttpServer(neverListened),
      stopBackgroundWork: async () => {},
      effects,
    });
    await shutdown("SIGTERM");
    expect(effects.report).not.toHaveBeenCalled();
    expect(effects.exit).toHaveBeenCalledWith(0);
  });

  it("still rejects a genuine close failure", async () => {
    const broken = {
      close: (callback?: (err?: Error) => void) => {
        callback?.(Object.assign(new Error("boom"), { code: "EIO" }));
        return broken;
      },
    } as unknown as http.Server;
    await expect(closeHttpServer(broken)).rejects.toThrow("boom");
  });

  it("runs once when a second signal arrives mid-shutdown", async () => {
    const effects = fakeEffects();
    let release!: () => void;
    const stopBackgroundWork = vi.fn(
      () => new Promise<void>((resolve) => (release = resolve)),
    );
    const onStart = vi.fn();
    const shutdown = createShutdown({
      closeServer: async () => {},
      stopBackgroundWork,
      onStart,
      effects,
    });
    const first = shutdown("SIGINT");
    await vi.waitFor(() => expect(stopBackgroundWork).toHaveBeenCalled());
    await shutdown("SIGTERM");
    release();
    await first;
    expect(onStart).toHaveBeenCalledOnce();
    expect(stopBackgroundWork).toHaveBeenCalledOnce();
    expect(effects.exit).toHaveBeenCalledOnce();
    expect(effects.exit).toHaveBeenCalledWith(0);
  });

  it("reports a genuine failure with the stage that failed", async () => {
    const effects = fakeEffects();
    const failure = new Error("worker would not stop");
    const shutdown = createShutdown({
      closeServer: async () => {},
      stopBackgroundWork: async () => {
        throw failure;
      },
      effects,
    });
    await shutdown("SIGTERM");
    expect(effects.report).toHaveBeenCalledWith(failure, {
      tags: { component: "shutdown", stage: "shutdown-workers" },
    });
    expect(effects.exit).toHaveBeenCalledWith(1);
  });
});
