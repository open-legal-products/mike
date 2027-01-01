import { afterEach, describe, expect, it, vi } from "vitest";
import { startLocalFiles, stopLocalFiles } from "./localFiles.sync";

afterEach(async () => {
  await stopLocalFiles();
  vi.unstubAllEnvs();
});

describe("starting to keep folders in step", () => {
  // An install that is not the desktop app must start whatever state its
  // database settings are in: it has no folders, so it asks for nothing.
  it("asks for no database where there are no folders", () => {
    vi.stubEnv("MIKE_LOCAL_FILES", "");
    const connect = vi.fn(() => {
      throw new Error("MIKE_DATABASE_URL is required when DB_DRIVER=postgres");
    });
    expect(() => startLocalFiles(connect)).not.toThrow();
    expect(connect).not.toHaveBeenCalled();
  });
});
