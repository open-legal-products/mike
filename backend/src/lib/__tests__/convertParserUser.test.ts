// LibreOffice runs as the parser user, so it cannot read the backend's
// environment from /proc. The backend image's backend is not root: its
// setuid helper starts LibreOffice and stops it. The real switch is checked
// in the image (scripts/test-backend-user.cjs); here stand-ins run as this user.
import { chmod, chown, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KILL_CONFIRM_MS } from "../extraction/parserUser";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, chown: vi.fn(async () => {}) };
});
vi.mock("../runtimeConfig", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../runtimeConfig")>()),
  uploadConversionTimeoutMs: () => 2_000,
}));

// Read as RTF from its bytes, so it is given to LibreOffice.
const RTF = Buffer.from("{\\rtf1 text}");

let directory: string;
let convert: typeof import("../convert.js");

async function script(name: string, lines: string[]): Promise<string> {
  const file = join(directory, name);
  await writeFile(file, ["#!/bin/sh", ...lines, ""].join("\n"));
  await chmod(file, 0o755);
  return file;
}

// Stand-in for soffice: record its workspace, then "convert" as told.
const CONVERT = [
  'for arg in "$@"; do last="$arg"; done',
  'name=$(basename "$last"); name="${name%.*}"',
  'out=""; fmt=""; prev=""',
  'for arg in "$@"; do',
  '  [ "$prev" = "--outdir" ] && out="$arg"',
  '  [ "$prev" = "--convert-to" ] && fmt="$arg"',
  '  prev="$arg"',
  "done",
];

async function helper(): Promise<string> {
  const file = await script("mike-as-parser", [
    `echo "$*" >> "${directory}/helper-log"`,
    'request="$1"; shift',
    'case "$request" in',
    `  soffice) exec "${directory}/soffice" "$@" ;;`,
    '  kill) kill -9 -"$1" ;;',
    '  remove) chmod -R u+rwx "$1"; find "$1" -mindepth 1 -delete ;;',
    "esac",
  ]);
  vi.stubEnv("EXTRACTION_USER_ID", "10001");
  vi.stubEnv("MIKE_PARSER_HELPER", file);
  return file;
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "mike-convert-user-"));
  await script("soffice", [
    `ls -ld "$HOME" "$PWD" > "${directory}/seen-modes"`,
    ...CONVERT,
    'printf converted > "$out/$name.$fmt"',
  ]);
  vi.stubEnv("SOFFICE_BINARY_PATH", join(directory, "soffice"));
  vi.mocked(spawn).mockClear();
  vi.mocked(chown).mockReset().mockImplementation(async () => {});
  vi.resetModules();
  convert = await import("../convert.js");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)("LibreOffice through the backend image's helper", () => {
  // On Linux the helper's fixed jail would be used, and it exists only in the
  // image: the stand-in helper works outside it, as it does on macOS.
  beforeEach(() => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  });

  it("starts in its own process group, in a workspace shared only with the parser user's group", async () => {
    const fake = await helper();
    expect((await convert.docxToPdf(RTF)).toString()).toBe("converted");

    const [command, args, options] = vi.mocked(spawn).mock.calls[0]!;
    expect(command).toBe(fake);
    expect(args?.[0]).toBe("soffice");
    expect(args).toContain("--headless");
    expect(options).toMatchObject({ detached: true });
    expect(options).not.toHaveProperty("uid");
    // Sticky and group-only: the converter cannot rename what the backend reads back.
    const modes = (await readFile(join(directory, "seen-modes"), "utf8")).split("\n").filter(Boolean);
    expect(modes).toEqual([expect.stringMatching(/^drwxrwx--T/), expect.stringMatching(/^drwxrwx--T/)]);
    const scratch = options!.env!.HOME!;
    expect(chown).toHaveBeenCalledWith(scratch, -1, 10001);
    expect(chown).toHaveBeenCalledWith(join(scratch, "work"), -1, 10001);
    expect(existsSync(scratch)).toBe(false);
  });

  it("reports a helper that cannot switch users as the converter being unavailable", async () => {
    await helper();
    await script("mike-as-parser", [
      'echo "mike-as-parser: the container runs with no-new-privileges" >&2',
      "exit 125",
    ]);
    await expect(convert.docxToPdf(RTF)).rejects.toMatchObject({
      kind: "conversion.unavailable",
      code: "conversion_unavailable",
      message: expect.stringContaining("no-new-privileges"),
    });
    // Nor can it remove anything: what the backend made, it removes itself.
    expect(existsSync(vi.mocked(spawn).mock.calls[0]![2]!.env!.HOME!)).toBe(false);
  });

  it("shares the workspace last, so no parser can reach below it while it is set up", async () => {
    await helper();
    const shared: { entry: string; reachable: boolean }[] = [];
    vi.mocked(chown).mockImplementation(async (target) => {
      const scratch = String(target).match(/^.*\/mike-soffice-[^/]+/)![0];
      shared.push({
        entry: String(target).slice(scratch.length) || "(workspace)",
        reachable: ((await stat(scratch)).mode & 0o077) !== 0,
      });
    });
    expect((await convert.docxToPdf(RTF)).toString()).toBe("converted");
    expect(shared.map(({ entry }) => entry)).toEqual([
      "/profile", "/profile/user", "/profile/user/registrymodifications.xcu", "/work", expect.stringMatching(/^\/work\/[^/]+$/), "(workspace)",
    ]);
    expect(shared.filter(({ reachable }) => reachable)).toEqual([]);
  });

  it("reports a workspace it cannot share as the converter being unavailable", async () => {
    await helper();
    vi.mocked(chown).mockRejectedValueOnce(Object.assign(new Error("EPERM"), { code: "EPERM" }));
    await expect(convert.docxToPdf(RTF)).rejects.toMatchObject({
      kind: "conversion.unavailable",
      cause: { code: "EPERM" },
    });
    expect(spawn).not.toHaveBeenCalled();
  });

  it("stops a converter that never finishes through the helper", async () => {
    await helper();
    await script("soffice", [`echo $$ > "${directory}/soffice-pid"`, "exec sleep 30"]);
    await expect(convert.docxToPdf(RTF)).rejects.toMatchObject({ kind: "conversion.timeout" });
    const pid = (await readFile(join(directory, "soffice-pid"), "utf8")).trim();
    expect(await readFile(join(directory, "helper-log"), "utf8")).toContain(`kill ${pid}\n`);
    expect(() => process.kill(Number(pid), 0)).toThrow();
  }, 10_000);

  it("stops waiting for a converter the helper cannot kill", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await helper();
    await script("mike-as-parser", [
      'request="$1"; shift',
      `[ "$request" = soffice ] && exec "${directory}/soffice" "$@"`,
      // At the process limit, say: the kill never happens.
      "exit 1",
    ]);
    await script("soffice", [`echo $$ > "${directory}/soffice-pid"`, "exec sleep 30"]);
    const started = Date.now();
    try {
      await expect(convert.docxToPdf(RTF)).rejects.toMatchObject({ kind: "conversion.timeout" });
      expect(Date.now() - started).toBeLessThan(2_000 + KILL_CONFIRM_MS + 2_000);
      expect(errors.mock.calls).toEqual(expect.arrayContaining([
        ["[parser-user]", "The parser user's process group could not be killed", { pid: expect.any(Number), reason: expect.stringMatching(/exited with 1$/) }],
        ["[convert]", "LibreOffice did not exit after it was killed", { pid: expect.any(Number), waitedMs: KILL_CONFIRM_MS }],
      ]));
    } finally {
      process.kill(Number((await readFile(join(directory, "soffice-pid"), "utf8")).trim()), "SIGKILL");
    }
  }, 15_000);

  it("reports a workspace the parser user left, without following anything in it", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await helper();
    await script("mike-as-parser", [
      'request="$1"; shift',
      `[ "$request" = soffice ] && exec "${directory}/soffice" "$@"`,
      "exit 0",
    ]);
    await writeFile(join(directory, "keep"), "x");
    await script("soffice", [
      `ln -s "${directory}" "$HOME/link"`,
      ...CONVERT,
      'printf converted > "$out/$name.$fmt"',
    ]);
    expect((await convert.docxToPdf(RTF)).toString()).toBe("converted");
    const scratch = vi.mocked(spawn).mock.calls[0]![2]!.env!.HOME!;
    try {
      expect(await readFile(join(directory, "keep"), "utf8")).toBe("x");
      expect(errors).toHaveBeenCalledWith(
        "[convert]",
        expect.objectContaining({ message: "A conversion workspace could not be removed" }),
        { scratch, code: "ENOTEMPTY" },
      );
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it("removes what LibreOffice left that the backend cannot, through the helper", async () => {
    await helper();
    await script("soffice", [
      'mkdir "$HOME/locked" && touch "$HOME/locked/lock" && chmod 500 "$HOME/locked"',
      ...CONVERT,
      'printf converted > "$out/$name.$fmt"',
    ]);
    expect((await convert.docxToPdf(RTF)).toString()).toBe("converted");
    const scratch = vi.mocked(spawn).mock.calls[0]![2]!.env!.HOME!;
    expect(await readFile(join(directory, "helper-log"), "utf8")).toContain(`remove ${scratch}\n`);
    expect(existsSync(scratch)).toBe(false);
  });
});

describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)("LibreOffice without the backend image's helper", () => {
  it.each([["unset", undefined], ["blank", " "]])(
    "is unavailable, rather than run as the backend, when the parser user is set and the helper is %s",
    async (_setting, value) => {
      vi.stubEnv("EXTRACTION_USER_ID", "10001");
      vi.stubEnv("MIKE_PARSER_HELPER", value);
      await expect(convert.docxToPdf(RTF)).rejects.toMatchObject({
        kind: "conversion.unavailable",
        message: expect.stringMatching(/EXTRACTION_USER_ID is 10001.*neither root nor has the backend image's helper/),
      });
      expect(spawn).not.toHaveBeenCalled();
    },
  );

  it("runs as this process's own user when no parser user is set", async () => {
    vi.stubEnv("EXTRACTION_USER_ID", undefined);
    expect((await convert.docxToPdf(RTF)).toString()).toBe("converted");
    const [command, , options] = vi.mocked(spawn).mock.calls[0]!;
    expect(command).toBe(join(directory, "soffice"));
    expect(options).not.toHaveProperty("uid");
    expect(chown).not.toHaveBeenCalled();
  });
});

describe.skipIf(process.platform === "win32")("LibreOffice's output", () => {
  it("is read only as a file it wrote, never through a link", async () => {
    await writeFile(join(directory, "secret"), "the backend's own file");
    await script("soffice", [...CONVERT, `ln -s "${directory}/secret" "$out/$name.$fmt"`]);
    await expect(convert.docxToPdf(RTF)).rejects.toMatchObject({ kind: "conversion.no_output" });
    expect(await readdir(directory)).toContain("secret");
  });

  it("is never a hard link to a file of the backend's", async () => {
    await writeFile(join(directory, "secret"), "the backend's own file");
    await script("soffice", [...CONVERT, `ln "${directory}/secret" "$out/$name.$fmt"`]);
    await expect(convert.docxToPdf(RTF)).rejects.toMatchObject({ kind: "conversion.no_output" });
  });
});
