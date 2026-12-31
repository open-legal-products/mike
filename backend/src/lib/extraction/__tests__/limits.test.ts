import { describe, expect, it } from "vitest";
import { extractionLauncher } from "../limits";

describe("extractionLauncher", () => {
  it("bounds the parser's address space on Linux, and nowhere else", () => {
    expect(extractionLauncher("linux", {})).toBe("prlimit");
    expect(extractionLauncher("darwin", {})).toBeNull();
    expect(extractionLauncher("win32", {})).toBeNull();
  });

  // Electron's executable ends on SIGTRAP inside that limit, before running
  // the parser at all: every document in the desktop app on Linux went unread.
  it("does not launch Electron's executable inside the limit", () => {
    expect(extractionLauncher("linux", { electron: "45.0.0" })).toBeNull();
  });
});
