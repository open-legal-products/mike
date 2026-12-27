// A document can make LibreOffice load a local file or fetch a URL built from
// an environment variable, so the converter must never run with the backend's
// environment, and its profile must refuse linked content.
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const SECRETS = {
  SUPABASE_SECRET_KEY: "sb_secret_test_value",
  USER_API_KEYS_ENCRYPTION_SECRET: "encryption-test-value",
  R2_SECRET_ACCESS_KEY: "r2-test-value",
  ANTHROPIC_API_KEY: "provider-test-value",
};

let directory: string;
let convert: typeof import("../convert.js");

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "mike-convert-lockdown-"));
  await writeFile(join(directory, "source.docx"), "{\\rtf1 text}");
  // Stand in for soffice: record what it was started with, then "convert".
  const binary = join(directory, "soffice");
  await writeFile(
    binary,
    [
      "#!/bin/sh",
      `env > "${directory}/seen-env"`,
      `pwd > "${directory}/seen-cwd"`,
      `echo "$@" > "${directory}/seen-args"`,
      'for arg in "$@"; do',
      '  case "$arg" in -env:UserInstallation=file://*) profile="${arg#-env:UserInstallation=file://}" ;; esac',
      '  last="$arg"',
      "done",
      `cp "$profile/user/registrymodifications.xcu" "${directory}/seen-registry"`,
      'name=$(basename "$last"); name="${name%.*}"',
      'out=""; fmt=""; prev=""',
      'for arg in "$@"; do',
      '  [ "$prev" = "--outdir" ] && out="$arg"',
      '  [ "$prev" = "--convert-to" ] && fmt="$arg"',
      '  prev="$arg"',
      "done",
      'printf converted > "$out/$name.$fmt"',
      "",
    ].join("\n"),
  );
  await chmod(binary, 0o755);
  process.env.SOFFICE_BINARY_PATH = binary;
  Object.assign(process.env, SECRETS);
  vi.resetModules();
  convert = await import("../convert.js");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  delete process.env.SOFFICE_BINARY_PATH;
  for (const name of Object.keys(SECRETS)) delete process.env[name];
  await rm(directory, { recursive: true, force: true });
});

async function seenEnvironment(): Promise<Record<string, string>> {
  const lines = (await readFile(join(directory, "seen-env"), "utf8")).split("\n");
  return Object.fromEntries(
    lines.filter((line) => line.includes("=")).map((line) => {
      const at = line.indexOf("=");
      return [line.slice(0, at), line.slice(at + 1)];
    }),
  );
}

async function expectLockedDown(): Promise<void> {
  const env = await seenEnvironment();
  for (const [name, value] of Object.entries(SECRETS)) {
    expect(env[name]).toBeUndefined();
    expect(JSON.stringify(env)).not.toContain(value);
  }
  // Nothing of the backend's but what the allowlist names.
  const inherited = Object.keys(env).filter(
    (name) => !["PATH", "LANG", "LC_ALL", "TZ", "HOME", "USERPROFILE", "TMPDIR", "TMP", "TEMP", "PWD", "SHLVL", "_", "OLDPWD", "__CF_USER_TEXT_ENCODING"].includes(name),
  );
  expect(inherited).toEqual([]);

  const registry = await readFile(join(directory, "seen-registry"), "utf8");
  expect(registry).toContain('oor:name="BlockUntrustedRefererLinks" oor:op="fuse"><value>true</value>');
  expect(registry).toContain('oor:name="DisableMacrosExecution" oor:op="fuse"><value>true</value>');
  expect(registry).toContain('oor:name="ooInetProxyType" oor:op="fuse"><value>2</value>');

  // The scratch directory it ran in (its HOME) is gone.
  const scratch = env.HOME;
  expect(scratch).toMatch(/mike-soffice-/);
  const parent = join(scratch, "..");
  expect((await readdir(parent)).filter((name) => scratch.endsWith(name))).toEqual([]);
}

describe("LibreOffice runs without the backend's environment", () => {
  it("does not launch an ordinary converter with an empty image launcher setting", async () => {
    vi.stubEnv("MIKE_OFFICE_LAUNCHER", "");
    await expect(convert.docxToPdf(Buffer.from("{\\rtf1 text}"))).rejects.toMatchObject({
      kind: "conversion.unavailable",
    });
    expect(await readdir(directory)).not.toContain("seen-env");
  });

  it("does not fall back to an ordinary converter if the image launcher is missing", async () => {
    vi.stubEnv("MIKE_OFFICE_LAUNCHER", join(directory, "missing-launcher"));
    await expect(convert.docxToPdf(Buffer.from("{\\rtf1 text}"))).rejects.toMatchObject({
      cause: { code: "ENOENT" },
    });
    expect(await readdir(directory)).not.toContain("seen-env");
  });

  it("starts the configured converter through the image launcher", async () => {
    vi.stubEnv("MIKE_OFFICE_LAUNCHER", join(directory, "soffice"));
    vi.stubEnv("SOFFICE_BINARY_PATH", process.execPath);
    expect((await convert.docxToPdf(Buffer.from("{\\rtf1 text}"))).toString()).toBe("converted");
    expect((await readFile(join(directory, "seen-args"), "utf8")).split(" ")[0]).toBe(process.execPath);
    await expectLockedDown();
  });

  it("reports failed sandbox setup as unavailable without starting a second converter", async () => {
    const launcher = join(directory, "unavailable-launcher");
    await writeFile(launcher, "#!/bin/sh\nexit 125\n", { mode: 0o755 });
    vi.stubEnv("MIKE_OFFICE_LAUNCHER", launcher);
    await expect(convert.docxToPdf(Buffer.from("{\\rtf1 text}"))).rejects.toMatchObject({
      kind: "conversion.unavailable",
      code: "conversion_unavailable",
    });
    expect(await readdir(directory)).not.toContain("seen-env");
  });

  it("for an upload converted on disk", async () => {
    const output = await convert.officeFileToPdf(
      join(directory, "source.docx"),
      join(directory, "out"),
    );
    expect(output).toBe(join(directory, "out", "source.pdf"));
    expect(await readFile(output, "utf8")).toBe("converted");
    await expectLockedDown();
  });

  it("for a document converted in memory", async () => {
    const pdf = await convert.docxToPdf(Buffer.from("{\\rtf1 text}"));
    expect(pdf.toString()).toBe("converted");
    await expectLockedDown();
  });

  it("names the importer from the file's bytes", async () => {
    await convert.docxToPdf(Buffer.from("{\\rtf1 text}"));
    const args = await readFile(join(directory, "seen-args"), "utf8");
    expect(args).toContain("--infilter=Rich Text Format");
  });

  it("does not start LibreOffice for a file that is some other format", async () => {
    // An OpenDocument file under a Word or PowerPoint name: LibreOffice would
    // open it as what it is and load the objects it links to.
    const flatOpenDocument = Buffer.from(
      '<?xml version="1.0"?><office:document office:mimetype="application/vnd.oasis.opendocument.presentation"/>',
    );
    await writeFile(join(directory, "report.ppt"), flatOpenDocument);
    // Started one at a time: a rejection nobody is awaiting yet is reported
    // as unhandled, which fails the run.
    for (const attempt of [
      () => convert.docxToPdf(flatOpenDocument),
      () => convert.officeFileToPdf(join(directory, "report.ppt"), join(directory, "out")),
    ]) {
      await expect(attempt()).rejects.toMatchObject({ code: "conversion_failed" });
    }
    await expect(readFile(join(directory, "seen-env"), "utf8")).rejects.toThrow();
  });
});

describe("a binary file that names both a Word and a PowerPoint stream", () => {
  it("is tried with the other importer when the first cannot load it", async () => {
    // The stand-in loads nothing as Word, as LibreOffice does for a deck.
    const binary = join(directory, "soffice");
    await writeFile(
      binary,
      [
        "#!/bin/sh",
        `echo "$@" >> "${directory}/seen-args"`,
        'case "$*" in *"--infilter=MS Word 97"*) exit 0 ;; esac',
        'out=""; prev=""; for arg in "$@"; do [ "$prev" = "--outdir" ] && out="$arg"; prev="$arg"; last="$arg"; done',
        'name=$(basename "$last"); printf converted > "$out/${name%.*}.pdf"',
        "",
      ].join("\n"),
    );
    await chmod(binary, 0o755);
    const deck = Buffer.concat([
      Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
      Buffer.from("PowerPoint Document", "utf16le"),
      Buffer.from("WordDocument", "utf16le"),
    ]);
    expect((await convert.docxToPdf(deck)).toString()).toBe("converted");
    const attempts = (await readFile(join(directory, "seen-args"), "utf8")).trim().split("\n");
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toContain("--infilter=MS Word 97");
    expect(attempts[1]).toContain("--infilter=MS PowerPoint 97");
  });
});

describe("a file in an older generation of its format", () => {
  it("is tried with the older importers once the current one cannot load it", async () => {
    // The stand-in loads it only as Word 95, as LibreOffice does for such a file.
    const binary = join(directory, "soffice");
    await writeFile(
      binary,
      [
        "#!/bin/sh",
        `echo "$@" >> "${directory}/seen-args"`,
        'case "$*" in *"--infilter=MS Word 95"*) ;; *) exit 0 ;; esac',
        'out=""; prev=""; for arg in "$@"; do [ "$prev" = "--outdir" ] && out="$arg"; prev="$arg"; last="$arg"; done',
        'name=$(basename "$last"); printf converted > "$out/${name%.*}.pdf"',
        "",
      ].join("\n"),
    );
    await chmod(binary, 0o755);
    const word95 = Buffer.concat([
      Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
      Buffer.from("WordDocument", "utf16le"),
    ]);
    expect((await convert.docxToPdf(word95)).toString()).toBe("converted");
    const attempts = (await readFile(join(directory, "seen-args"), "utf8")).trim().split("\n");
    expect(attempts.map((line) => /--infilter=(.*?) --convert-to/.exec(line)?.[1])).toEqual([
      "MS Word 97",
      "MS Word 95",
    ]);
  });

  it("moves on when LibreOffice fails on a file the importer cannot load", async () => {
    // Later LibreOffice versions exit with a failure status in that case.
    const binary = join(directory, "soffice");
    await writeFile(
      binary,
      [
        "#!/bin/sh",
        'case "$*" in *"--infilter=PowerPoint 3"*) ;; *) echo "Error: source file could not be loaded" >&2; exit 1 ;; esac',
        'out=""; prev=""; for arg in "$@"; do [ "$prev" = "--outdir" ] && out="$arg"; prev="$arg"; last="$arg"; done',
        'name=$(basename "$last"); printf converted > "$out/${name%.*}.pdf"',
        "",
      ].join("\n"),
    );
    await chmod(binary, 0o755);
    const powerpoint95 = Buffer.concat([
      Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
      Buffer.from("PowerPoint Document", "utf16le"),
    ]);
    expect((await convert.docxToPdf(powerpoint95)).toString()).toBe("converted");
  });

  it("gives up with the last importer's failure when none can load it", async () => {
    const binary = join(directory, "soffice");
    await writeFile(binary, `#!/bin/sh\necho "$@" >> "${directory}/seen-args"\nexit 0\n`);
    await chmod(binary, 0o755);
    const both = Buffer.concat([
      Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
      Buffer.from("WordDocument", "utf16le"),
      Buffer.from("PowerPoint Document", "utf16le"),
    ]);
    await expect(convert.docxToPdf(both)).rejects.toMatchObject({ kind: "conversion.no_output" });
    const attempts = (await readFile(join(directory, "seen-args"), "utf8")).trim().split("\n");
    // Both current importers before any older one.
    expect(attempts.map((line) => /--infilter=(.*?) --convert-to/.exec(line)?.[1])).toEqual([
      "MS Word 97",
      "MS PowerPoint 97",
      "MS Word 95",
      "MS WinWord 6.0",
      "PowerPoint 3",
    ]);
  });
});

describe("convertibleKinds", () => {
  const zip = async (names: string[]) => {
    const { default: JSZip } = await import("jszip");
    const archive = new JSZip();
    for (const name of names) archive.file(name, "x");
    return archive.generateAsync({ type: "nodebuffer" });
  };
  const ole2 = (stream: string) =>
    Buffer.concat([
      Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
      Buffer.alloc(2 * 1024 * 1024),
      Buffer.from(stream, "utf16le"),
    ]);
  const kinds = (bytes: Buffer) => convert.convertibleKinds(convert.bufferReader(bytes));

  it("reads Word, PowerPoint and RTF files", async () => {
    expect(await kinds(await zip(["[Content_Types].xml", "word/document.xml"]))).toEqual(["docx"]);
    expect(await kinds(await zip(["[Content_Types].xml", "ppt/presentation.xml"]))).toEqual(["pptx"]);
    expect(await kinds(ole2("WordDocument"))).toEqual(["doc"]);
    expect(await kinds(ole2("PowerPoint Document"))).toEqual(["ppt"]);
    expect(await kinds(Buffer.from("{\\rtf1 text}"))).toEqual(["rtf"]);
  });

  it("reads the formats' older generations", async () => {
    // PowerPoint 4 has its own stream name; Word for Windows 2 its own signature.
    expect(await kinds(ole2("PP40"))).toEqual(["ppt"]);
    expect(await kinds(Buffer.from([0xdb, 0xa5, 0x2d, 0x00, 0x31, 0x40]))).toEqual(["word2"]);
  });

  it("reads a stream name in any letter case", async () => {
    expect(await kinds(ole2("worddocument"))).toEqual(["doc"]);
    expect(await kinds(ole2("WORDDOCUMENT"))).toEqual(["doc"]);
    expect(await kinds(ole2("POWERPOINT DOCUMENT"))).toEqual(["ppt"]);
  });

  it("offers both kinds for a binary file that names both streams", async () => {
    const both = Buffer.concat([ole2("PowerPoint Document"), Buffer.from("WordDocument", "utf16le")]);
    expect(await kinds(both)).toEqual(["doc", "ppt"]);
  });

  it("reads nothing else as convertible", async () => {
    // An OpenDocument package is a ZIP too.
    expect(await kinds(await zip(["mimetype", "content.xml"]))).toEqual([]);
    expect(await kinds(ole2("Workbook"))).toEqual([]);
    expect(await kinds(Buffer.from("<html>"))).toEqual([]);
    expect(await kinds(Buffer.alloc(0))).toEqual([]);
  });
});

describe("LibreOffice's profile", () => {
  it("never updates links, runs macros or reaches the network", () => {
    const settings = Object.fromEntries(
      [...convert.sofficeRegistryModifications().matchAll(
        /<item oor:path="([^"]+)"><prop oor:name="([^"]+)" oor:op="fuse"><value>([^<]*)<\/value><\/prop><\/item>/g,
      )].map(([, path, name, value]) => [`${path}/${name}`, value]),
    );
    expect(settings).toEqual({
      "/org.openoffice.Office.Common/Security/Scripting/BlockUntrustedRefererLinks": "true",
      "/org.openoffice.Office.Common/Security/Scripting/DisableMacrosExecution": "true",
      "/org.openoffice.Office.Common/Security/Scripting/MacroSecurityLevel": "3",
      // sw/inc/linkenum.hxx: NEVER, MANUAL, AUTOMATIC.
      "/org.openoffice.Office.Writer/Content/Update/Link": "0",
      // sc/inc/global.hxx ScLkUpdMode: LM_ALWAYS, LM_NEVER, LM_ON_DEMAND.
      "/org.openoffice.Office.Calc/Content/Update/Link": "1",
      "/org.openoffice.Inet/Settings/ooInetProxyType": "2",
      "/org.openoffice.Inet/Settings/ooInetHTTPProxyName": "127.0.0.1",
      "/org.openoffice.Inet/Settings/ooInetHTTPProxyPort": "9",
      "/org.openoffice.Inet/Settings/ooInetHTTPSProxyName": "127.0.0.1",
      "/org.openoffice.Inet/Settings/ooInetHTTPSProxyPort": "9",
      "/org.openoffice.Inet/Settings/ooInetNoProxy": "",
    });
  });
});
