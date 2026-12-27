import { afterAll, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parserHelperProblem, parserUser, removeSharedWorkspace, sweepJailAsParser } from "../parserUser";

const directory = mkdtempSync(path.join(tmpdir(), "mike-parser-user-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

function script(name: string, body: string): string {
  const file = path.join(directory, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

describe("parserUser", () => {
  const env = (extra: Record<string, string> = {}) =>
    ({ EXTRACTION_USER_ID: "10001", ...extra }) as NodeJS.ProcessEnv;

  it("has root start children as the parser user itself, ignoring a helper", () => {
    expect(parserUser(env({ MIKE_PARSER_HELPER: "/helper" }), "linux", 0)).toEqual({ uid: 10001, helper: null });
  });

  it("has any other backend go through the image's helper", () => {
    expect(parserUser(env({ MIKE_PARSER_HELPER: "/helper" }), "linux", 10002)).toEqual({ uid: 10001, helper: "/helper" });
  });

  it("names no helper outside the image", () => {
    expect(parserUser(env({ MIKE_PARSER_HELPER: " " }), "linux", 10002)).toEqual({ uid: 10001, helper: null });
  });

  it.each([
    ["no parser user is set", {} as NodeJS.ProcessEnv, "linux", 10002],
    ["the process already is the parser user", env(), "linux", 10001],
    ["on Windows", env(), "win32", null],
  ] as const)("runs children as this process's own user when %s", (_case, values, platform, uid) => {
    expect(parserUser(values, platform, uid)).toBeNull();
  });
});

describe.skipIf(process.platform === "win32")("parserHelperProblem", () => {
  it("is null when the helper switches to EXTRACTION_USER_ID and the backend shares its group", () => {
    expect(parserHelperProblem(script("ok", "echo 10001"), 10001, [10002, 10001])).toBeNull();
  });

  it("reports what the helper says when it cannot switch", () => {
    const helper = script("blocked", 'echo "mike-as-parser: the container runs with no-new-privileges" >&2; exit 125');
    expect(parserHelperProblem(helper, 10001, [10001])).toBe("mike-as-parser: the container runs with no-new-privileges.");
  });

  it("reports a helper the backend cannot run", () => {
    expect(parserHelperProblem(path.join(directory, "missing"), 10001, [10001])).toMatch(/could not be run \(ENOENT\)/);
  });

  it("reports a helper that switches to another user than EXTRACTION_USER_ID", () => {
    expect(parserHelperProblem(script("other", "echo 10001"), 20000, [20000])).toMatch(/switches to user 10001, not EXTRACTION_USER_ID 20000/);
  });

  it("reports a backend outside the parser user's group", () => {
    expect(parserHelperProblem(script("ok", "echo 10001"), 10001, [10002])).toMatch(/not a member of group 10001.*10002:10002/s);
  });

  it("gives the helper no environment", () => {
    const seen = path.join(directory, "seen-env");
    const helper = script("env", `env > "${seen}"; echo 10001`);
    parserHelperProblem(helper, 10001, [10001]);
    const names = readFileSync(seen, "utf8").split("\n").filter(Boolean).map((line) => line.split("=")[0]);
    expect(names.filter((name) => !["PWD", "SHLVL", "_", "OLDPWD", "__CF_USER_TEXT_ENCODING"].includes(name))).toEqual([]);
  });
});

describe.skipIf(process.platform === "win32")("sweepJailAsParser", () => {
  it("asks the helper to sweep, with no environment, and never fails", async () => {
    const seen = path.join(directory, "seen-sweep");
    await sweepJailAsParser(script("sweep", `echo "$*" > "${seen}"; env >> "${seen}"; exit 125`));
    const [request, ...environment] = readFileSync(seen, "utf8").split("\n").filter(Boolean);
    expect(request).toBe("sweep");
    expect(environment.map((line) => line.split("=")[0]).filter((name) => !["PWD", "SHLVL", "_", "OLDPWD", "__CF_USER_TEXT_ENCODING"].includes(name))).toEqual([]);
    await expect(sweepJailAsParser(path.join(directory, "missing"))).resolves.toBeUndefined();
  });
});

describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)("removeSharedWorkspace", () => {
  // A workspace as a conversion leaves it: what the backend made (work/input),
  // and what the parser user made, including a directory it left 0500 and a
  // link out of the workspace.
  function workspace(): { root: string; outside: string } {
    const root = mkdtempSync(path.join(directory, "workspace-"));
    const outside = mkdtempSync(path.join(directory, "outside-"));
    writeFileSync(path.join(outside, "keep"), "x");
    mkdirSync(path.join(root, "work"));
    writeFileSync(path.join(root, "work", "input"), "x");
    mkdirSync(path.join(root, "locked"));
    writeFileSync(path.join(root, "locked", "file"), "x");
    chmodSync(path.join(root, "locked"), 0o500);
    symlinkSync(outside, path.join(root, "link"));
    return { root, outside };
  }
  const user = (helper: string | null) => ({ uid: 10001, helper });

  it("has the parser user remove its entries, then removes only its own and the workspace", async () => {
    const log = path.join(directory, "remove-log");
    // Stands in for the helper: the parser user's entries, not links' targets.
    const helper = script("remove", `echo "$*" >> "${log}"; chmod u+rwx "$2/locked"; rm -rf "$2/locked" "$2/link"`);
    const { root, outside } = workspace();
    await removeSharedWorkspace(root, user(helper), [path.join(root, "work", "input"), path.join(root, "work")]);
    expect(existsSync(root)).toBe(false);
    expect(readFileSync(log, "utf8")).toBe(`remove ${root}\n`);
    expect(readFileSync(path.join(outside, "keep"), "utf8")).toBe("x");
  });

  it("never walks what is left, and says the workspace remains", async () => {
    const helper = script("leave", "exit 0");
    const { root, outside } = workspace();
    try {
      await expect(removeSharedWorkspace(root, user(helper), [path.join(root, "work", "input"), path.join(root, "work")]))
        .rejects.toMatchObject({ code: "ENOTEMPTY" });
      expect(readFileSync(path.join(outside, "keep"), "utf8")).toBe("x");
      expect(existsSync(path.join(root, "locked", "file"))).toBe(true);
      expect(existsSync(path.join(root, "work"))).toBe(false);
    } finally {
      chmodSync(path.join(root, "locked"), 0o700);
    }
  });

  it("removes a workspace no parser user shared as before", async () => {
    const root = mkdtempSync(path.join(directory, "workspace-"));
    mkdirSync(path.join(root, "nested"));
    writeFileSync(path.join(root, "nested", "file"), "x");
    await removeSharedWorkspace(root, null);
    expect(existsSync(root)).toBe(false);
  });
});
