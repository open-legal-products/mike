import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import type { FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";

import { AppError } from "./appError";
import { KILL_CONFIRM_MS, killAsParser, parserUser, removeSharedWorkspace, shareWithParser, sweepJailAsParser } from "./extraction/parserUser";
import { logError } from "./log";
import { uploadConversionTimeoutMs } from "./runtimeConfig";

let _sofficeBinaryPaths: string[] | null = null;

// Server-log text for the operator (never sent to a client). The backend
// Docker image and backend/nixpacks.toml both install LibreOffice; any other
// host has to install it or point at its soffice binary.
const CONVERTER_UNAVAILABLE_MESSAGE =
  "LibreOffice (soffice) was not found, so Office documents cannot be " +
  "converted to PDF (uploads are kept without a PDF rendition; previews " +
  "and text extraction of legacy Office files fail). Install LibreOffice " +
  "(the backend Docker image and backend/nixpacks.toml include it) or set " +
  "SOFFICE_BINARY_PATH or LIBREOFFICE_BINARY_PATH to the soffice " +
  "executable, then restart the backend and worker.";

/** Keep legacy consumer codes derived from the more precise diagnostic kind. */
const CONVERSION_CODES = {
  "conversion.unavailable": "conversion_unavailable",
  "conversion.timeout": "conversion_timeout",
  "conversion.failed": "conversion_failed",
  "conversion.no_output": "conversion_failed",
} as const;
type ConversionKind = keyof typeof CONVERSION_CODES;

export class ConversionError extends AppError {
  readonly code: (typeof CONVERSION_CODES)[ConversionKind];

  constructor(kind: ConversionKind, message: string, options?: { cause?: unknown }) {
    super(kind, message, options);
    this.code = CONVERSION_CODES[kind];
  }
}

/**
 * No usable LibreOffice. Discovered up front (no binary passed the access
 * check) it carries the `conversion_unavailable` code; discovered by a spawn
 * that failed it carries no code of its own, so the attempt's errno (ENOENT,
 * EACCES) on the cause is what reaches `failure_code`, as it did when the
 * raw spawn error was thrown. Both name the kind.
 */
function converterUnavailable(cause?: unknown): AppError {
  if (cause !== undefined) {
    return new AppError(
      "conversion.unavailable",
      CONVERTER_UNAVAILABLE_MESSAGE,
      { cause },
    );
  }
  return new ConversionError(
    "conversion.unavailable",
    CONVERTER_UNAVAILABLE_MESSAGE,
  );
}

function executablePath(filePath: string) {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveSofficeBinaryPaths(): string[] {
  if (_sofficeBinaryPaths) return _sofficeBinaryPaths;

  const candidates = new Set<string>();
  for (const envName of [
    "SOFFICE_BINARY_PATH",
    "LIBREOFFICE_BINARY_PATH",
    "LIBRE_OFFICE_EXE",
  ]) {
    const value = process.env[envName]?.trim();
    if (value) candidates.add(value);
  }

  const pathDirs = (process.env.PATH ?? "")
    .split(path.delimiter)
    .filter(Boolean);
  for (const dir of pathDirs) {
    candidates.add(path.join(dir, "soffice"));
    candidates.add(path.join(dir, "libreoffice"));
  }

  for (const filePath of [
    "/usr/bin/libreoffice",
    "/usr/bin/soffice",
    "/snap/bin/libreoffice",
    "/opt/libreoffice/program/soffice",
    "/opt/libreoffice7.6/program/soffice",
    // The official macOS installer keeps soffice inside the app bundle and
    // puts nothing on PATH, so a backend run outside Docker on a Mac would
    // otherwise report LibreOffice as missing while it is installed.
    "/Applications/LibreOffice.app/Contents/MacOS/soffice",
  ]) {
    candidates.add(filePath);
  }

  _sofficeBinaryPaths = [...candidates].filter(executablePath);
  return _sofficeBinaryPaths;
}

// LibreOffice opens files that people upload, and a document can ask it to
// load other things: a linked image or object, a local file, a URL built from
// an environment variable. So it never runs with what the backend holds:
//
//   - its environment is built here, from this allowlist, and carries no
//     application credential;
//   - it runs as the parser user (EXTRACTION_USER_ID) when the backend is
//     root or the backend image's helper can switch to it, so it cannot read
//     the backend's environment from /proc either;
//   - its profile refuses linked content, macros and link updates, and sends
//     HTTP(S) to a proxy that is not there;
//   - it is told which importer to use, from what the bytes are, so a file
//     cannot arrive as one format and be opened as another;
//   - where the image provides a jail (SOFFICE_JAIL_DIR), it is confined to
//     it with chroot, so a linked object can name nothing outside: not the
//     application's files, not /proc, not another conversion's scratch
//     a jail that cannot be used makes the converter unavailable;
//   - where the image provides a launcher (MIKE_OFFICE_LAUNCHER), it starts
//     through it, in the jail or not, and through the image's helper always:
//     Landlock lets it read only system files and write only its scratch
//     directory, and seccomp denies it network sockets;
//   - it works in a scratch directory of its own, removed afterwards.
const SOFFICE_ENV_ALLOWLIST = [
  "PATH",
  "Path",
  "SystemRoot",
  "SYSTEMROOT",
  "windir",
  "LANG",
  "LC_ALL",
  "TZ",
] as const;

export function sofficeEnvironment(
  scratch: string,
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const name of SOFFICE_ENV_ALLOWLIST) {
    if (env[name] !== undefined) result[name] = env[name];
  }
  result.HOME = result.USERPROFILE = scratch;
  result.TMPDIR = result.TMP = result.TEMP = scratch;
  return result;
}

const REGISTRY_SETTINGS: [path: string, name: string, value: string][] = [
  // Linked images, objects and sections of a document from an untrusted
  // location (every location: none is trusted) are not loaded.
  ["/org.openoffice.Office.Common/Security/Scripting", "BlockUntrustedRefererLinks", "true"],
  ["/org.openoffice.Office.Common/Security/Scripting", "DisableMacrosExecution", "true"],
  ["/org.openoffice.Office.Common/Security/Scripting", "MacroSecurityLevel", "3"],
  // Never update links on load (Writer: 0 is never; Calc: 1 is never, 2 is
  // on request). Impress and Draw have no such setting.
  ["/org.openoffice.Office.Writer/Content/Update", "Link", "0"],
  ["/org.openoffice.Office.Calc/Content/Update", "Link", "1"],
  // A manual proxy (type 2; 1 would follow the system's) on the discard port:
  // an HTTP(S) fetch fails at once.
  ["/org.openoffice.Inet/Settings", "ooInetProxyType", "2"],
  ["/org.openoffice.Inet/Settings", "ooInetHTTPProxyName", "127.0.0.1"],
  ["/org.openoffice.Inet/Settings", "ooInetHTTPProxyPort", "9"],
  ["/org.openoffice.Inet/Settings", "ooInetHTTPSProxyName", "127.0.0.1"],
  ["/org.openoffice.Inet/Settings", "ooInetHTTPSProxyPort", "9"],
  ["/org.openoffice.Inet/Settings", "ooInetNoProxy", ""],
];

export function sofficeRegistryModifications(): string {
  const items = REGISTRY_SETTINGS.map(
    ([itemPath, name, value]) =>
      `<item oor:path="${itemPath}"><prop oor:name="${name}" oor:op="fuse"><value>${value}</value></prop></item>`,
  );
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<oor:items xmlns:oor="http://openoffice.org/2001/registry" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">',
    ...items,
    "</oor:items>",
    "",
  ].join("\n");
}

/**
 * The user LibreOffice runs as: the parser user when one is configured,
 * otherwise this process's own (no EXTRACTION_USER_ID, the parser child
 * itself, Windows). A parser user that this process can neither switch to
 * (it is not root) nor reach through the backend image's helper makes the
 * converter unavailable, rather than running LibreOffice as the backend.
 */
function sofficeUser(): { uid: number; helper: string | null } | null {
  const user = parserUser();
  if (!user || user.helper || process.getuid?.() === 0) return user;
  throw new ConversionError(
    "conversion.unavailable",
    `EXTRACTION_USER_ID is ${user.uid}, but this backend is neither root nor has the backend image's helper (MIKE_PARSER_HELPER), so it cannot run LibreOffice as that user`,
  );
}

// A converter running as another user can replace its output with a link to
// something only the backend may read. Open the file itself, never a link.
const OUTPUT_FLAGS =
  fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

// The jail the backend image's helper always confines LibreOffice to, and
// starts the jail's copy of the launcher in (backend/office/as-parser.c),
// whatever SOFFICE_JAIL_DIR and MIKE_OFFICE_LAUNCHER say.
const HELPER_JAIL = "/opt/mike-soffice-jail";
// LibreOffice's own binary inside the jail. The `soffice` wrapper script
// refuses to start without /proc, which the jail does not have; the binary
// needs only its library path.
const JAIL_PROGRAM_DIRECTORY = "/usr/lib/libreoffice/program";
const JAIL_BINARY = `${JAIL_PROGRAM_DIRECTORY}/soffice.bin`;
// Where each conversion's scratch directory goes, inside the jail. Its /tmp
// is left to LibreOffice's IPC sockets, which the launcher lets it remove.
const JAIL_SCRATCH_DIRECTORY = "var/tmp";
// soffice.bin asks to be started again after it first writes its profile.
const SOFFICE_RESTART_EXIT_CODE = 81;

/**
 * The image's sandbox launcher (backend/office/launcher.c), which starts the
 * program it is given under Landlock and seccomp. Undefined where none is
 * configured. Once configured, every conversion goes through it: an empty or
 * broken setting fails the conversion rather than running LibreOffice
 * without it.
 */
function officeLauncher(): string | undefined {
  return process.env.MIKE_OFFICE_LAUNCHER;
}

// The launcher reserves this exit status for failing to apply its policy.
const LAUNCHER_SETUP_EXIT_CODE = 125;

/** A caller's own bounds on one conversion, in place of the upload defaults. */
export type ConversionLimits = {
  /** For the whole conversion. Default: UPLOAD_CONVERT_TIMEOUT_MS. */
  timeoutMs?: number;
  /** LibreOffice's memory, enforced by prlimit on Linux. Default: no limit. */
  memoryMb?: number;
};

// The device nodes LibreOffice needs inside the jail. The image's build makes
// them where its builder may; one without CAP_MKNOD (Vercel's, any rootless
// one) cannot, and leaves them to the first conversion.
const JAIL_DEVICES = [
  { name: "null", mode: "666", major: "1", minor: "3" },
  { name: "urandom", mode: "444", major: "1", minor: "9" },
] as const;

function isCharacterDevice(target: string): Promise<boolean> {
  return fs.promises.stat(target).then(
    (stats) => stats.isCharacterDevice(),
    () => false,
  );
}

/**
 * Makes the device nodes the jail does not have. Returns null when all are
 * there, otherwise why one is not.
 */
async function ensureJailDevices(directory: string): Promise<string | null> {
  for (const device of JAIL_DEVICES) {
    const target = path.join(directory, "dev", device.name);
    if (await isCharacterDevice(target)) continue;
    const made = await new Promise<boolean>((resolve) => {
      execFile("mknod", ["-m", device.mode, target, "c", device.major, device.minor], { env: { PATH: process.env.PATH } }, (error) => resolve(!error));
    });
    // The API and each worker thread decide this separately and share the
    // jail: when two start together, the second mknod fails on a node the
    // first has just made.
    if (made || (await isCharacterDevice(target))) continue;
    const occupied = await fs.promises.lstat(target).then(
      () => true,
      () => false,
    );
    return occupied
      ? `${target} exists but is not a character device (remove it, or rebuild the jail)`
      : `${target} is missing and this host does not let the backend make it (CAP_MKNOD, or a read-only ${path.join(directory, "dev")})`;
  }
  return null;
}

let _sofficeJail: Promise<string | null> | null = null;

/**
 * The directory LibreOffice is confined to, or null when it runs in the
 * backend's own filesystem. Through the backend image's helper it is always
 * the helper's jail: the helper enters it and makes its device nodes if the
 * image has none, and a host that does not permit chroot (or, then, mknod)
 * makes the converter unavailable. Otherwise it is SOFFICE_JAIL_DIR,
 * for a backend that is root and has a parser user (chroot needs root, and
 * root inside a jail can leave it). A jail that backend was given and cannot
 * use (no chroot, no mknod where the image was built without the jail's
 * device nodes, a missing program, an unwritable scratch directory) makes
 * the converter unavailable too: LibreOffice never runs outside a jail it
 * was meant to be in. Decided once per process.
 */
export function sofficeJail(): Promise<string | null> {
  return (_sofficeJail ??= (async () => {
    if (process.platform !== "linux") return null;
    const user = parserUser();
    if (user?.helper) return HELPER_JAIL;
    const configured = process.env.SOFFICE_JAIL_DIR?.trim();
    if (!configured || !user || process.getuid?.() !== 0) return null;
    // Absolute: chroot is started from "/", not from the backend's directory.
    const directory = path.resolve(configured);
    const launcher = officeLauncher();
    // Says why once, where an operator reads it, then fails every conversion.
    const unusable = (reason: string): never => {
      const message = `${reason}, so Office conversion is unavailable: LibreOffice does not run outside the jail in SOFFICE_JAIL_DIR.`;
      console.warn(`[convert] ${message}`);
      throw new ConversionError("conversion.unavailable", message);
    };
    for (const program of [JAIL_BINARY, ...(launcher ? [launcher] : [])]) {
      if (!executablePath(path.join(directory, program))) {
        unusable(`SOFFICE_JAIL_DIR is set, but ${path.join(directory, program)} is not an executable`);
      }
    }
    const scratch = path.join(directory, JAIL_SCRATCH_DIRECTORY);
    try {
      await fs.promises.access(scratch, fs.constants.W_OK);
    } catch {
      unusable(`${scratch} is not writable (a read-only root filesystem?)`);
    }
    const permitted = await new Promise<boolean>((resolve) => {
      execFile("chroot", [directory, "/usr/bin/true"], { env: { PATH: process.env.PATH } }, (error) => resolve(!error));
    });
    if (!permitted) unusable("This host does not let the backend use chroot (CAP_SYS_CHROOT)");
    const deviceProblem = await ensureJailDevices(directory);
    if (deviceProblem) unusable(deviceProblem);
    return directory;
  })());
}

// LibreOffice import filters for each kind of file this backend converts, the
// current format's first. The kind is read from the bytes, never from the
// name: left to itself LibreOffice picks an importer by content, so a file
// uploaded as report.ppt could be an OpenDocument drawing, whose linked
// objects it loads from the local disk. Every name here must be one
// LibreOffice knows: given a name it does not know, it goes back to picking.
const IMPORT_FILTERS = {
  docx: ["MS Word 2007 XML"],
  pptx: ["Impress MS PowerPoint 2007 XML"],
  // Word 97 and later, then Word 95 and Word 6, which share the container.
  doc: ["MS Word 97", "MS Word 95", "MS WinWord 6.0"],
  // PowerPoint 97 and later, then PowerPoint 95 and 4.
  ppt: ["MS PowerPoint 97", "PowerPoint 3"],
  // Word for Windows 2, from before the compound file container.
  word2: ["MS WinWord 5"],
  rtf: ["Rich Text Format"],
} as const;
type ConvertibleKind = keyof typeof IMPORT_FILTERS;

/** Every kind's current importer, then the older ones. */
function importFilters(kinds: ConvertibleKind[]): string[] {
  return [
    ...kinds.map((kind) => IMPORT_FILTERS[kind][0]),
    ...kinds.flatMap((kind) => IMPORT_FILTERS[kind].slice(1)),
  ];
}

const OLE2_SIGNATURE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const RTF_SIGNATURE = Buffer.from("{\\rtf");
const WORD2_SIGNATURE = Buffer.from([0xdb, 0xa5]);
// Compound file stream names, lower case: the format compares them without
// regard to case, and files exist that spell them either way.
const OLE2_WORD_STREAM = Buffer.from("worddocument", "utf16le");
const OLE2_POWERPOINT_STREAM = Buffer.from("powerpoint document", "utf16le");
const OLE2_POWERPOINT4_STREAM = Buffer.from("pp40", "utf16le");

type ByteReader = {
  size: number;
  read(offset: number, length: number): Promise<Buffer>;
};

/** Names in a ZIP's central directory, or null when it cannot be read. */
async function zipDirectoryNames(file: ByteReader): Promise<Set<string> | null> {
  const tailLength = Math.min(file.size, 22 + 0xffff);
  const tail = await file.read(file.size - tailLength, tailLength);
  let eocd = -1;
  for (let at = tail.length - 22; at >= 0; at--) {
    if (tail.readUInt32LE(at) === 0x06054b50) {
      eocd = at;
      break;
    }
  }
  if (eocd < 0) return null;
  const directorySize = tail.readUInt32LE(eocd + 12);
  const directoryStart = tail.readUInt32LE(eocd + 16);
  // ZIP64, or a directory far larger than any Office file has.
  if (directoryStart === 0xffffffff || directorySize > 8 * 1024 * 1024) return null;
  if (directoryStart + directorySize > file.size) return null;
  const directory = await file.read(directoryStart, directorySize);
  const names = new Set<string>();
  let at = 0;
  while (at + 46 <= directory.length && directory.readUInt32LE(at) === 0x02014b50) {
    const nameLength = directory.readUInt16LE(at + 28);
    const name = directory.toString("latin1", at + 46, at + 46 + nameLength);
    names.add(name.replace(/\\/g, "/"));
    at += 46 + nameLength + directory.readUInt16LE(at + 30) + directory.readUInt16LE(at + 32);
  }
  return names;
}

/** Which of the lower-case needles the file holds, in any letter case. */
async function whichOccur(file: ByteReader, needles: Buffer[]): Promise<boolean[]> {
  const chunk = 1024 * 1024;
  const overlap = Math.max(...needles.map((needle) => needle.length));
  const found = needles.map(() => false);
  for (let offset = 0; offset < file.size && found.includes(false); offset += chunk) {
    // A copy, lower-cased byte by byte to match the lower-case needles.
    const bytes = Buffer.from(await file.read(offset, Math.min(chunk + overlap, file.size - offset)));
    for (let at = 0; at < bytes.length; at++) {
      if (bytes[at] >= 0x41 && bytes[at] <= 0x5a) bytes[at] += 0x20;
    }
    needles.forEach((needle, index) => {
      if (!found[index] && bytes.includes(needle)) found[index] = true;
    });
  }
  return found;
}

/**
 * What a file is, from its bytes: a Word or PowerPoint file of any
 * generation, or RTF (which Word saves under .doc). Empty for anything else.
 * An older binary file that embeds one of the other kind names both streams,
 * so it yields both, the likelier first, for the caller to try in turn.
 * Reads the signature, then only a ZIP's directory or, for the older binary
 * formats, the file in slices: never the whole file at once.
 */
export async function convertibleKinds(file: ByteReader): Promise<ConvertibleKind[]> {
  const head = await file.read(0, Math.min(8, file.size));
  if (head.subarray(0, RTF_SIGNATURE.length).equals(RTF_SIGNATURE)) return ["rtf"];
  if (head.equals(OLE2_SIGNATURE)) {
    // The stream names sit in the compound file's directory, as UTF-16.
    const [word, powerpoint, powerpoint4] = await whichOccur(file, [
      OLE2_WORD_STREAM,
      OLE2_POWERPOINT_STREAM,
      OLE2_POWERPOINT4_STREAM,
    ]);
    return [
      ...(word ? ["doc" as const] : []),
      ...(powerpoint || powerpoint4 ? ["ppt" as const] : []),
    ];
  }
  if (head.subarray(0, WORD2_SIGNATURE.length).equals(WORD2_SIGNATURE)) return ["word2"];
  if (head.length >= 4 && head.readUInt32LE(0) === 0x04034b50) {
    const names = await zipDirectoryNames(file);
    if (names?.has("word/document.xml")) return ["docx"];
    if (names?.has("ppt/presentation.xml")) return ["pptx"];
  }
  return [];
}

export function bufferReader(bytes: Buffer): ByteReader {
  return {
    size: bytes.length,
    read: async (offset, length) => bytes.subarray(offset, offset + length),
  };
}

async function withFileReader<T>(
  filePath: string,
  use: (file: ByteReader) => Promise<T>,
): Promise<T> {
  const handle = await fs.promises.open(filePath, "r");
  try {
    const { size } = await handle.stat();
    return await use({
      size,
      read: async (offset, length) => {
        const buffer = Buffer.alloc(length);
        const { bytesRead } = await handle.read(buffer, 0, length, offset);
        return buffer.subarray(0, bytesRead);
      },
    });
  } finally {
    await handle.close();
  }
}

/**
 * Convert one file with LibreOffice inside its scratch directory and hand
 * the converted file to `collect` before the directory is removed.
 * Throws ConversionError, or the unavailable error.
 */
async function runSoffice<T>(
  source: { bytes: Buffer } | { path: string },
  fileName: string,
  format: string,
  collect: (converted: FileHandle) => Promise<T>,
  limits: ConversionLimits = {},
): Promise<T> {
  const launcher = officeLauncher();
  if (launcher === "") throw converterUnavailable();
  const binary = resolveSofficeBinaryPaths()[0];
  if (!binary) throw converterUnavailable();
  // One deadline for the conversion, however many times LibreOffice starts.
  const timeoutMs = limits.timeoutMs ?? uploadConversionTimeoutMs();
  const deadlineAt = Date.now() + timeoutMs;
  // On Linux a memory limit is set by prlimit, which then starts the command.
  const limited = (command: string, args: string[]): [string, string[]] => {
    if (limits.memoryMb === undefined || process.platform !== "linux") return [command, args];
    // The parser child's own bounds (extraction/isolated.ts): data, and an
    // address space with room for mapped code.
    const bytes = limits.memoryMb * 1024 * 1024;
    const addressBytes = bytes + 1024 ** 3;
    return ["prlimit", [`--data=${bytes}:${bytes}`, `--as=${addressBytes}:${addressBytes}`, "--core=0:0", "--", command, ...args]];
  };
  // Avoid glibc arena reservations exhausting the address space at low use.
  const limitEnvironment = limits.memoryMb === undefined ? {} : { MALLOC_ARENA_MAX: "2" };

  const user = sofficeUser();
  const helper = user?.helper ?? null;
  const jail = await sofficeJail();
  // As LibreOffice sees a path: inside the jail, the jail is its root.
  const seen = (file: string) => (jail ? `/${path.relative(jail, file)}` : file);
  const scratch = await fs.promises.mkdtemp(
    path.join(jail ? path.join(jail, JAIL_SCRATCH_DIRECTORY) : os.tmpdir(), "mike-soffice-"),
  );
  const profile = path.join(scratch, "profile");
  const profileUser = path.join(profile, "user");
  const work = path.join(scratch, "work");
  const registry = path.join(profileUser, "registrymodifications.xcu");
  const inputPath = path.join(work, path.basename(fileName));
  // Who else could have written to the workspace, once it is shared.
  let sharedWith: typeof user = null;
  try {
    await fs.promises.mkdir(profileUser, { recursive: true });
    await fs.promises.mkdir(work);
    await fs.promises.writeFile(registry, sofficeRegistryModifications());
    if ("bytes" in source) await fs.promises.writeFile(inputPath, source.bytes);
    else await fs.promises.copyFile(source.path, inputPath);
    const kinds =
      "bytes" in source
        ? await convertibleKinds(bufferReader(source.bytes))
        : await withFileReader(inputPath, convertibleKinds);
    if (kinds.length === 0) {
      throw new ConversionError(
        "conversion.failed",
        "The file is not a Word, PowerPoint or RTF document, so it was not given to LibreOffice",
      );
    }

    if (user) {
      // The backend keeps the workspace and shares it with the parser user's
      // group. Every shared directory is sticky, so a parser cannot rename or
      // replace what the backend made: the directories it reads the output
      // from, or what it removes afterwards. The workspace itself is shared
      // last: until then it is this process's alone (0700), so no parser can
      // swap a path below it while these follow them.
      const shared: [string, number][] = [
        [profile, 0o1770],
        [profileUser, 0o1770],
        [registry, 0o660],
        [work, 0o1770],
        [inputPath, 0o640],
        [scratch, 0o1770],
      ];
      try {
        for (const [target, mode] of shared) await shareWithParser(target, user.uid, mode);
        sharedWith = user;
      } catch (error) {
        throw new ConversionError(
          "conversion.unavailable",
          `The conversion workspace could not be shared with user ${user.uid}`,
          { cause: error },
        );
      }
    }

    // A process group of its own, so a deadline can stop every process
    // LibreOffice started. Not inside the parser child: the backend stops
    // that by killing the parser's group, which LibreOffice has to stay in.
    const ownProcessGroup =
      process.platform !== "win32" && process.env.MIKE_EXTRACTION_PARSER !== "1";
    const timedOutError = () => new ConversionError(
      "conversion.timeout",
      `LibreOffice conversion timed out after ${timeoutMs}ms`,
    );
    const attempt = async (importFilter: string): Promise<FileHandle> => {
      let stderr = "";
      const sofficeArguments = [
        `-env:UserInstallation=${pathToFileURL(seen(profile)).href}`,
        "--headless",
        `--infilter=${importFilter}`,
        "--convert-to",
        format,
        "--outdir",
        seen(work),
        seen(inputPath),
      ];
      // Through the launcher, when there is one, which then starts LibreOffice.
      const program = (file: string): string[] => (launcher ? [launcher, path.resolve(file)] : [file]);
      const launch = () => new Promise<number | null>((resolve, reject) => {
        const [command, ...commandArguments] = program(binary);
        // Through the helper, LibreOffice runs as the parser user in the
        // helper's jail, under the jail's copy of the launcher, in a process
        // group of its own that only the helper may kill.
        const child = helper
          ? spawn(...limited(helper, ["soffice", ...sofficeArguments]), {
              cwd: jail ? "/" : work,
              detached: ownProcessGroup,
              env: { ...sofficeEnvironment(seen(scratch)), ...limitEnvironment },
              stdio: ["ignore", "ignore", "pipe"],
            })
          : jail
          ? spawn(
              ...limited("chroot", [
                `--userspec=${user!.uid}:${user!.uid}`,
                jail,
                ...program(JAIL_BINARY),
                ...sofficeArguments,
              ]),
              {
                cwd: "/",
                detached: ownProcessGroup,
                env: {
                  ...sofficeEnvironment(seen(scratch)),
                  ...limitEnvironment,
                  LD_LIBRARY_PATH: JAIL_PROGRAM_DIRECTORY,
                },
                stdio: ["ignore", "ignore", "pipe"],
              },
            )
          : spawn(...limited(command, [...commandArguments, ...sofficeArguments]), {
              cwd: work,
              detached: ownProcessGroup,
              env: { ...sofficeEnvironment(scratch), ...limitEnvironment },
              ...(user ? { uid: user.uid, gid: user.uid } : {}),
              stdio: ["ignore", "ignore", "pipe"],
            });
        let timedOut = false;
        let abandon: ReturnType<typeof setTimeout> | undefined;
        // LibreOffice can wedge on a malformed document and never exit, which
        // would hold this worker slot for the life of the process.
        const deadline = setTimeout(() => {
          timedOut = true;
          if (helper && child.pid) {
            // Reported once it has closed, so its workspace is removed after
            // it. A kill that fails (at the process limit, say) must not hold
            // the slot either: stop waiting after a while.
            killAsParser(helper, child.pid);
            abandon = setTimeout(() => {
              logError("convert", "LibreOffice did not exit after it was killed", { pid: child.pid, waitedMs: KILL_CONFIRM_MS });
              reject(timedOutError());
            }, KILL_CONFIRM_MS);
            abandon.unref();
            return;
          }
          // The soffice launcher starts soffice.bin as a child, which keeps
          // the stderr pipe open: kill the whole group, and do not wait for
          // the pipe to close before reporting the timeout.
          try {
            if (ownProcessGroup && child.pid) process.kill(-child.pid, "SIGKILL");
            else child.kill("SIGKILL");
          } catch {
            child.kill("SIGKILL");
          }
          reject(timedOutError());
        }, Math.max(1, deadlineAt - Date.now()));
        deadline.unref();
        child.stderr?.on("data", (chunk) => {
          stderr = `${stderr}${String(chunk)}`.slice(-4_096);
        });
        child.once("error", (error) => {
          clearTimeout(deadline);
          // The binary was found but could not be started. Removed since
          // discovery or not executable here, the converter is unavailable;
          // anything else (EAGAIN, EMFILE) is this attempt failing. Either way
          // the spawn error's errno rides along as the cause.
          const code = (error as { code?: unknown }).code;
          reject(
            code === "ENOENT" || code === "EACCES"
              ? converterUnavailable(error)
              : new ConversionError(
                  "conversion.failed",
                  "LibreOffice conversion failed",
                  { cause: error },
                ),
          );
        });
        child.once("close", (code) => {
          clearTimeout(deadline);
          clearTimeout(abandon);
          if (timedOut) {
            reject(timedOutError());
          } else if (code === 0 || code === SOFFICE_RESTART_EXIT_CODE) {
            resolve(code);
          } else if (
            (helper && code !== null && code >= 125 && code <= 127) ||
            (launcher && code === LAUNCHER_SETUP_EXIT_CODE)
          ) {
            // 125: the helper could not switch users or enter the jail, or
            // the launcher could not apply its policy (no Landlock ABI 3 or
            // seccomp); 126/127: prlimit could not run the helper. A host
            // without that support should not mark a valid document as
            // corrupt.
            reject(new ConversionError(
              "conversion.unavailable",
              `LibreOffice could not be started in its sandbox: ${stderr.trim() || "setup failed"}`,
            ));
          } else {
            reject(
              new ConversionError(
                "conversion.failed",
                `LibreOffice conversion failed with exit code ${code ?? "unknown"}${stderr ? `: ${stderr}` : ""}`,
              ),
            );
          }
        });
      });
      if ((await launch()) === SOFFICE_RESTART_EXIT_CODE) await launch();

      const convertedPath = path.join(
        work,
        `${path.parse(inputPath).name}.${format}`,
      );
      try {
        return await fs.promises.open(convertedPath, OUTPUT_FLAGS);
      } catch (error) {
        // soffice exits 0 without writing anything when it cannot load the
        // source ("Error: source file could not be loaded" on stderr). That is a
        // rejected document, not a missing file: the code says so for callers,
        // the kind names the shape for Sentry, and LibreOffice's reason stays in
        // the message for the server log (the boundary keeps only code and kind).
        throw new ConversionError(
          "conversion.no_output",
          `LibreOffice exited without producing a file${stderr ? `: ${stderr}` : ""}`,
          { cause: error },
        );
      }
    };

    const filters = importFilters(kinds);
    for (const [index, importFilter] of filters.entries()) {
      try {
        const converted = await attempt(importFilter);
        try {
          // Another user's hard link to a file of the backend's would pass
          // for LibreOffice's output too.
          const status = await converted.stat();
          if (!status.isFile() || status.nlink !== 1) {
            throw new ConversionError(
              "conversion.no_output",
              "LibreOffice's output is not a file of its own",
            );
          }
          return await collect(converted);
        } finally {
          await converted.close();
        }
      } catch (error) {
        // This importer could not load it: try the next the file could be for.
        // LibreOffice says so by exiting cleanly without a file, or, in later
        // versions, with a failure status.
        const unloadable =
          error instanceof ConversionError &&
          (error.kind === "conversion.no_output" || error.kind === "conversion.failed");
        if (!unloadable || index === filters.length - 1) throw error;
      }
    }
    throw new ConversionError("conversion.failed", "LibreOffice conversion failed");
  } finally {
    // A killed child leaves lock files behind in its user profile.
    await removeSharedWorkspace(scratch, sharedWith, [registry, profileUser, profile, inputPath, work]).catch((error: NodeJS.ErrnoException) => {
      logError("convert", new Error("A conversion workspace could not be removed", { cause: error }), { scratch, code: error.code });
    });
    if (jail) await (helper ? sweepJailAsParser(helper) : removeAbandonedSockets(path.join(jail, "tmp")));
  }
}

// Longer than any conversion is allowed to run.
const ABANDONED_SOCKET_AGE_MS = 15 * 60_000;

/**
 * LibreOffice puts a socket straight into /tmp, whatever TMPDIR says, and a
 * killed one leaves it there. In the jail nothing else would remove them.
 */
async function removeAbandonedSockets(directory: string): Promise<void> {
  const names = await fs.promises.readdir(directory).catch(() => []);
  await Promise.all(
    names
      .filter((name) => name.startsWith("OSL_PIPE_"))
      .map(async (name) => {
        const socket = path.join(directory, name);
        const { mtimeMs } = await fs.promises.lstat(socket);
        if (Date.now() - mtimeMs > ABANDONED_SOCKET_AGE_MS) await fs.promises.unlink(socket);
      })
      .map((removal) => removal.catch(() => {})),
  );
}

function convertBuffer(
  buffer: Buffer,
  fileName: string,
  format: string,
  limits?: ConversionLimits,
): Promise<Buffer> {
  return runSoffice(
    { bytes: buffer },
    fileName,
    format,
    (converted) => converted.readFile(),
    limits,
  );
}

const ZIP_EOCD_SIGNATURE = 0x06054b50;
const ZIP_CENTRAL_ENTRY_SIGNATURE = 0x02014b50;
const ZIP_LOCAL_HEADER_SIGNATURE = 0x04034b50;
const ZIP_EOCD_SIZE = 22;
const ZIP_MAX_COMMENT_SIZE = 0xffff;
const BACKSLASH = 0x5c;
const SLASH = 0x2f;

type ZipNameLocation = { central: number; local: number; length: number };

/**
 * Where each entry's name sits in the central directory and in its local
 * header, or null when the archive is not one this scan can read safely
 * (including ZIP64, which a DOCX within the upload limit has no need for).
 * Only headers are read; no entry's data is touched.
 */
function zipEntryNameLocations(buffer: Buffer): ZipNameLocation[] | null {
  let eocd = -1;
  const lowest = Math.max(0, buffer.length - ZIP_EOCD_SIZE - ZIP_MAX_COMMENT_SIZE);
  for (let at = buffer.length - ZIP_EOCD_SIZE; at >= lowest; at--) {
    if (buffer.readUInt32LE(at) === ZIP_EOCD_SIGNATURE) {
      eocd = at;
      break;
    }
  }
  if (eocd < 0) return null;

  const count = buffer.readUInt16LE(eocd + 10);
  const directoryStart = buffer.readUInt32LE(eocd + 16);
  if (count === 0xffff || directoryStart === 0xffffffff) return null;

  const locations: ZipNameLocation[] = [];
  let at = directoryStart;
  for (let index = 0; index < count; index++) {
    if (at + 46 > buffer.length) return null;
    if (buffer.readUInt32LE(at) !== ZIP_CENTRAL_ENTRY_SIGNATURE) return null;
    const nameLength = buffer.readUInt16LE(at + 28);
    const name = at + 46;
    const next =
      name + nameLength + buffer.readUInt16LE(at + 30) + buffer.readUInt16LE(at + 32);
    if (next > buffer.length) return null;

    const local = buffer.readUInt32LE(at + 42);
    if (local === 0xffffffff || local + 30 + nameLength > buffer.length) return null;
    if (buffer.readUInt32LE(local) !== ZIP_LOCAL_HEADER_SIGNATURE) return null;
    // A local header that names the entry differently from the directory is
    // not something to patch blindly; leave the whole archive alone.
    if (buffer.readUInt16LE(local + 26) !== nameLength) return null;
    const localName = buffer.subarray(local + 30, local + 30 + nameLength);
    if (!localName.equals(buffer.subarray(name, name + nameLength))) return null;

    locations.push({ central: name, local: local + 30, length: nameLength });
    at = next;
  }
  return locations;
}

/**
 * Some older Windows/Word archives store .docx entries with backslash
 * separators (e.g. `word\document.xml`). Mammoth and LibreOffice both look
 * up entries by exact string and miss those files, producing empty output
 * or conversion failures. Rename any such entries to the canonical
 * forward-slash form before handing the buffer off.
 *
 * The rename edits the name bytes in the central directory and local
 * headers of a copy of the archive. `\` and `/` are one byte each, so no
 * offset moves, and no entry is decompressed or re-encoded: the work and the
 * memory are bounded by the upload's own size whatever the entries would
 * inflate to and whatever sizes their headers claim. (Inflating the entries
 * to rewrite them, as this used to, let a small upload expand to gigabytes
 * in the worker's heap.) An archive this scan cannot read, or whose
 * backslash name would collide with an existing entry, is left as it is,
 * exactly as an archive that needs no renaming.
 */
export async function normalizeDocxZipPaths(buffer: Buffer): Promise<Buffer> {
  if (buffer.length < ZIP_EOCD_SIZE) return buffer;
  const locations = zipEntryNameLocations(buffer);
  if (!locations) return buffer;

  const names = new Set(
    locations.map(({ central, length }) =>
      buffer.toString("latin1", central, central + length),
    ),
  );
  const renames = locations.filter(({ central, length }) => {
    const name = buffer.toString("latin1", central, central + length);
    if (!name.includes("\\")) return false;
    const renamed = name.replace(/\\/g, "/");
    if (names.has(renamed)) return false;
    names.add(renamed);
    return true;
  });
  if (renames.length === 0) return buffer;

  const patched = Buffer.from(buffer);
  for (const { central, local, length } of renames) {
    for (let offset = 0; offset < length; offset++) {
      if (patched[central + offset] === BACKSLASH) patched[central + offset] = SLASH;
      if (patched[local + offset] === BACKSLASH) patched[local + offset] = SLASH;
    }
  }
  return patched;
}

/**
 * Convert a DOCX/DOC buffer to PDF using LibreOffice.
 * Throws if LibreOffice is not installed or conversion fails.
 */
export async function docxToPdf(buffer: Buffer, limits?: ConversionLimits): Promise<Buffer> {
  const normalized = await normalizeDocxZipPaths(buffer);
  return convertBuffer(normalized, "source", "pdf", limits);
}

/**
 * Convert an Office document from disk and leave the generated PDF on disk.
 * This is the upload-worker path: it avoids loading either the source file or
 * converted PDF into the Node.js process.
 */
export async function officeFileToPdf(
  inputPath: string,
  outputDirectory: string,
): Promise<string> {
  await fs.promises.mkdir(outputDirectory, { recursive: true });
  const outputPath = path.join(
    outputDirectory,
    `${path.parse(inputPath).name}.pdf`,
  );
  await runSoffice(
    { path: inputPath },
    path.basename(inputPath),
    "pdf",
    (converted) =>
      pipeline(
        converted.createReadStream({ autoClose: false }),
        fs.createWriteStream(outputPath),
      ),
  );
  return outputPath;
}

/**
 * Storage key of a document's PDF rendition. With a version slug the key is
 * per version, so a rendition never overwrites another version's.
 */
export function convertedPdfKey(
  userId: string,
  docId: string,
  versionSlug?: string,
): string {
  return versionSlug
    ? `converted-pdfs/${userId}/${docId}/${versionSlug}.pdf`
    : `converted-pdfs/${userId}/${docId}.pdf`;
}
