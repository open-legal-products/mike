// One parser slot per calling thread. Queue coordination remains responsive;
// a reusable child process keeps parsers warm behind an OS memory boundary.
import path from "node:path";
import type { Socket } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import type { ExtractionOp, ExtractionOps } from "./ops";
import { EXTRACTION_MAX_BYTES, ExtractionBusyError, ExtractionLimitError, extractionIsolated, extractionLauncher, extractionMemoryMb, extractionTimeoutMs } from "./limits";
import { KILL_CONFIRM_MS, killAsParser, parserUser, removeSharedWorkspace, shareWithParser } from "./parserUser";
import { asExtractionFailure, extractionFailureFromWire, type ExtractionFailureWire } from "./failure";
import { AppError } from "../appError";
import { logError } from "../log";
import { ConversionError, docxToPdf, sofficeJail } from "../convert";
import { isPresentationDocumentType, isWordDocumentType } from "../documentTypes";

export { EXTRACTION_MAX_BYTES, ExtractionBusyError, ExtractionLimitError } from "./limits";
export { ExtractionParseError } from "./failure";

type Result<K extends ExtractionOp> = Awaited<ReturnType<ExtractionOps[K]>>;
/** `timeoutMs` replaces the default parse deadline; `maxExpandedBytes` is the
 * archive budget of the ops that take one. */
export type ExtractOptions = { fileType?: string; timeoutMs?: number; maxExpandedBytes?: number };
export type ExtractInSlot = <K extends ExtractionOp>(op: K, bytes: ArrayBuffer, options?: ExtractOptions) => Promise<Result<K>>;
type Reply = { ok: true; result: unknown } | ({ ok: false; limited: boolean } & ExtractionFailureWire);

/** Hard OS memory boundary on Linux, including native buffers. Fail closed if
 * prlimit is unavailable. Other platforms retain process/heap and input/output
 * bounds, but do not claim the Linux OS-memory guarantee.
 */
export function extractionCommand(entry: string, helper: string | null = null): { command: string; args: string[] } {
  const launcher = extractionLauncher();
  const memoryMb = extractionMemoryMb();
  // The image's helper starts the image's own Node and parser entry with
  // these same options (backend/office/as-parser.c); it takes only the budget.
  const program = helper ? [helper, "parser", String(memoryMb)] : [
    process.execPath,
    "--disable-wasm-trap-handler",
    `--max-old-space-size=${memoryMb}`,
    ...(entry.endsWith(".ts") ? ["--require", require.resolve("tsx/cjs")] : []),
    entry,
  ];
  if (launcher) {
    const bytes = memoryMb * 1024 * 1024;
    // Writable heap/native allocations share the data limit. V8 also reserves
    // address space for code (and the TS loader in dev); bound that separately.
    const addressBytes = bytes + 1024 ** 3;
    return { command: launcher, args: [`--data=${bytes}:${bytes}`, `--as=${addressBytes}:${addressBytes}`, "--core=0:0", "--", ...program] };
  }
  return { command: program[0], args: program.slice(1) };
}

// Server-log text for the operator (never sent to a client).
const PARSER_UNAVAILABLE_MESSAGE =
  "The document parser process could not be started, so text extraction " +
  "and DOCX validation fail. On Linux it is launched through prlimit " +
  "(util-linux) to enforce its memory limit; install util-linux (the " +
  "backend Docker image and backend/nixpacks.toml include it, see " +
  "docs/deployment.md). No restart is needed once it is on PATH.";

const PARSER_USER_UNAVAILABLE_MESSAGE =
  "The document parser could not be started as its own user, so text " +
  "extraction and DOCX validation fail. The backend image starts it through " +
  "a setuid helper, which needs a container runtime without " +
  "no-new-privileges, a mount without nosuid, and CAP_SETUID, CAP_SETGID " +
  "and CAP_SYS_CHROOT (docs/deployment.md, \"The parser's own user\").";

function killParser(child: ChildProcess, helper: string | null): void {
  if (!child.pid) return;
  if (process.platform === "win32") {
    execFile("taskkill", ["/pid", String(child.pid), "/T", "/F"], () => { child.kill("SIGKILL"); });
  } else if (helper) {
    // This backend may not signal the parser user's processes itself.
    killAsParser(helper, child.pid);
  } else {
    // Includes LibreOffice descendants, including after the parser has exited.
    try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
  }
}

type Parser = {
  child: ChildProcess;
  helper: string | null;
  closed: Promise<void>;
  ended: boolean;
  memoryMb: number;
  started: boolean;
  files: number;
  idle?: ReturnType<typeof setTimeout>;
  abandon?: ReturnType<typeof setTimeout>;
};
let parser: Parser | null = null;
const RECYCLE_AFTER_FILES = 200;
const IDLE_SHUTDOWN_MS = 60_000;

function retire(p: Parser): void {
  if (parser === p) parser = null;
  clearTimeout(p.idle);
  killParser(p.child, p.helper);
  // A kill that fails (at the process limit, say) must not hold the parser
  // slot for good. Stop waiting: whoever waits on the child sees it close,
  // and the next parse starts a new parser.
  if (!p.ended && !p.abandon) {
    p.abandon = setTimeout(() => {
      if (p.ended) return;
      logError("extraction", "The parser did not exit after it was killed", { pid: p.child.pid, waitedMs: KILL_CONFIRM_MS });
      reference(p, false);
      p.child.emit("close", null, "SIGKILL");
    }, KILL_CONFIRM_MS);
    p.abandon.unref();
  }
}

/** Also used at test boundaries so no warm process outlives its configuration. */
export async function stopExtractionProcess(): Promise<void> {
  const p = parser;
  if (p) { retire(p); await p.closed; }
}

function reference(p: Parser, active: boolean): void {
  if (active) {
    p.child.ref(); p.child.channel?.ref();
    (p.child.stderr as Socket | null)?.ref();
  } else {
    p.child.unref(); p.child.channel?.unref();
    (p.child.stderr as Socket | null)?.unref();
  }
}

async function startParser(): Promise<Parser> {
  const entry = path.join(__dirname, __filename.endsWith(".ts") ? "process.ts" : "process.js");
  // A separate user, so the parser cannot read the backend's environment
  // (its secrets) from /proc. It can write only to its scratch directory.
  const user = parserUser();
  const helper = user?.helper ?? null;
  // As in convert.ts: never the backend's own user when a parser user is set.
  if (user && !helper && process.getuid?.() !== 0) {
    throw new AppError("extraction.parser_unavailable", PARSER_USER_UNAVAILABLE_MESSAGE);
  }
  const { command, args } = extractionCommand(entry, helper);
  const scratch = await mkdtemp(path.join(tmpdir(), "mike-extraction-"));
  // Until the child's close handler owns the scratch directory, a failure
  // here has to remove it. Nothing of the backend's is inside it, so it is
  // shared as soon as it exists.
  try {
    if (user) {
      try {
        await shareWithParser(scratch, user.uid, 0o770);
      } catch (error) {
        throw new AppError("extraction.parser_unavailable", PARSER_USER_UNAVAILABLE_MESSAGE, { cause: error });
      }
    }
    return launchParser(command, args, scratch, user);
  } catch (error) {
    await rm(scratch, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

function launchParser(command: string, args: string[], scratch: string, user: ReturnType<typeof parserUser>): Parser {
  const helper = user?.helper ?? null;
  // No application credentials or inherited NODE_OPTIONS in the parser.
  const env: NodeJS.ProcessEnv = {};
  for (const name of ["PATH", "SystemRoot", "HOME", "LANG", "MIKE_OFFICE_LAUNCHER", "SOFFICE_BINARY_PATH", "LIBREOFFICE_BINARY_PATH", "LIBRE_OFFICE_EXE"]) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  // Packaged desktop backends run under Electron's Node mode. Its executable
  // starts the GUI app again unless each parser child explicitly keeps Node mode.
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = "1";
  env.TMPDIR = env.TMP = env.TEMP = scratch;
  // Tells the converter it runs inside the parser (lib/convert.ts).
  env.MIKE_EXTRACTION_PARSER = "1";
  // The backend's home is not the parser user's to write (LibreOffice keeps
  // its profile there).
  if (user) env.HOME = scratch;
  // Avoid glibc arena reservations exhausting RLIMIT_AS at low actual usage.
  env.MALLOC_ARENA_MAX = "2";
  // detached: the parser leads its own process group, which killParser ends.
  const child = spawn(command, args, {
    env, detached: process.platform !== "win32",
    ...(user && !helper ? { uid: user.uid, gid: user.uid } : {}),
    stdio: ["ignore", "ignore", "pipe", "ipc"], serialization: "advanced",
  });
  const p: Parser = { child, helper, closed: Promise.resolve(), ended: false, memoryMb: extractionMemoryMb(), started: false, files: 0 };
  const onParentExit = () => killParser(child, helper);
  process.once("exit", onParentExit);
  child.once("spawn", () => { p.started = true; });
  // Idle child errors must still retire the process even without a parse listener.
  child.on("error", () => retire(p));
  p.closed = new Promise<void>((resolve) => child.once("close", () => {
    p.ended = true;
    clearTimeout(p.abandon);
    retire(p);
    process.removeListener("exit", onParentExit);
    void removeSharedWorkspace(scratch, user).catch((error: NodeJS.ErrnoException) => {
      logError("extraction", new Error("The parser's workspace could not be removed", { cause: error }), { scratch, code: error.code });
    }).then(resolve);
  }));
  // Idle retirement has no caller awaiting cleanup; active parses do await it.
  void p.closed.catch(() => {});
  return p;
}

/** The op that reads the PDF of a file only LibreOffice can open, if this is one. */
function legacyConversion(op: ExtractionOp, fileType: string): { op: ExtractionOp } | null {
  const type = fileType.toLowerCase();
  if (op === "legacyOfficeText") return { op: "pdfText" };
  const legacy = type !== "docx" && type !== "pptx" && (isWordDocumentType(type) || isPresentationDocumentType(type));
  return legacy && (op === "documentText" || op === "documentMarkdown") ? { op } : null;
}

async function extractInChild<K extends ExtractionOp>(op: K, bytes: ArrayBuffer, options: ExtractOptions & { deadlineAt?: number } = {}): Promise<Result<K>> {
  if (bytes.byteLength > EXTRACTION_MAX_BYTES) throw new ExtractionLimitError("source exceeds 150 MB");
  if (!extractionIsolated()) {
    const { EXTRACTION_OPS } = await import("./ops.js");
    try {
      return await EXTRACTION_OPS[op](bytes, options.fileType ?? "", options.maxExpandedBytes) as Result<K>;
    } catch (error) {
      // Classified as the isolated path is, so callers treat both alike.
      throw error instanceof ExtractionLimitError ? error : asExtractionFailure(error);
    }
  }
  // The parser cannot confine LibreOffice (chroot needs root), so where there
  // is a jail the backend converts a legacy file itself and the parser reads
  // the PDF: the same two steps the parser would have taken.
  const legacy = legacyConversion(op, options.fileType ?? "");
  // A jail the backend was given and cannot use fails the extraction, as the
  // conversion would have: the parser is not handed the file to convert.
  const jail = legacy
    ? await sofficeJail().catch((error: unknown) => { throw asExtractionFailure(error); })
    : null;
  if (legacy && jail) {
    // The parser's deadline and memory limit cover both steps, as they did
    // when the parser ran LibreOffice itself.
    const deadlineAt = Date.now() + extractionTimeoutMs();
    let pdf: Buffer;
    try {
      pdf = await docxToPdf(Buffer.from(bytes), {
        timeoutMs: extractionTimeoutMs(),
        memoryMb: extractionMemoryMb(),
      });
    } catch (error) {
      if (error instanceof ConversionError && error.kind === "conversion.timeout") {
        throw new ExtractionLimitError("parser deadline exceeded");
      }
      throw asExtractionFailure(error);
    }
    const converted = pdf.buffer.slice(pdf.byteOffset, pdf.byteOffset + pdf.byteLength) as ArrayBuffer;
    return extractInChild(legacy.op, converted, { fileType: "pdf", deadlineAt }) as Promise<Result<K>>;
  }
  if (parser && parser.memoryMb !== extractionMemoryMb()) await stopExtractionProcess();
  const p = parser ?? (parser = await startParser());
  clearTimeout(p.idle);
  reference(p, true);
  const { child } = p;
  return new Promise<Result<K>>((resolve, reject) => {
    let reply: Reply | undefined;
    let failure: Error | undefined;
    let diagnostics = "";
    const timeout = setTimeout(() => {
      failure = new ExtractionLimitError("parser deadline exceeded");
      retire(p);
    }, options.deadlineAt === undefined ? options.timeoutMs ?? extractionTimeoutMs() : Math.max(1, options.deadlineAt - Date.now()));
    const onDiagnostics = (chunk: Buffer) => {
      diagnostics = (diagnostics + chunk.toString()).slice(-8192);
    };
    const cleanup = () => {
      clearTimeout(timeout);
      child.removeListener("message", onMessage);
      child.removeListener("error", onError);
      child.removeListener("close", onClose);
      child.removeListener("spawn", send);
      child.stderr?.removeListener("data", onDiagnostics);
    };
    const onMessage = (message: Reply) => {
      if (failure) return;
      reply = message;
      if (!reply.ok || ++p.files >= RECYCLE_AFTER_FILES) { retire(p); return; }
      cleanup();
      p.idle = setTimeout(() => retire(p), IDLE_SHUTDOWN_MS);
      p.idle.unref();
      reference(p, false);
      resolve(reply.result as Result<K>);
    };
    // Before "spawn" the launcher itself failed; its errno stays on the cause.
    const onError = (error: Error) => {
      failure = p.started ? error : new AppError("extraction.parser_unavailable", PARSER_UNAVAILABLE_MESSAGE, { cause: error });
      retire(p);
    };
    const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      void p.closed.then(() => {
        if (failure instanceof ExtractionLimitError) reject(failure);
        else if (reply?.ok) resolve(reply.result as Result<K>);
        else if (reply) reject(reply.limited ? new ExtractionLimitError(reply.message) : extractionFailureFromWire(reply));
        // 125: the helper refused or could not switch users; 126/127: prlimit could not run it.
        else if (p.helper && code !== null && code >= 125 && code <= 127) {
          reject(new AppError("extraction.parser_unavailable", `${PARSER_USER_UNAVAILABLE_MESSAGE} ${diagnostics.trim()}`.trim()));
        } else if (signal === "SIGABRT" || /out of memory|allocation failed|cannot allocate memory|failed to map segment|ENOMEM/i.test(diagnostics)) {
          reject(new ExtractionLimitError("parser memory budget exceeded"));
        } else if (failure) reject(failure);
        else {
          // The signal separates an OOM-killer SIGKILL from a native crash.
          const exited = new AppError("extraction.process_exited", "extraction process exited without a result");
          reject(signal ? Object.assign(exited, { code: signal }) : exited);
        }
      }, reject);
    };
    const send = () => child.send({ op, bytes, fileType: options.fileType ?? "", maxExpandedBytes: options.maxExpandedBytes }, (error) => {
      if (error && !reply && !failure) onError(error);
    });
    child.stderr?.on("data", onDiagnostics);
    child.once("message", onMessage);
    child.once("error", onError);
    child.once("close", onClose);
    if (p.started) send(); else child.once("spawn", send);
  });
}

const MAX_WAITERS = 8;

// Separate download concurrency from parser concurrency. A slow storage read
// must not stop another already-downloaded tabular row from being parsed.
type AdmissionOptions = { waitMs?: number; interactive?: boolean };

function admission(limit: number, maxWaiters = MAX_WAITERS) {
  const queue: Array<{ grant: () => void; interactive?: boolean }> = [];
  let active = 0;
  return async <T>(options: AdmissionOptions, work: () => Promise<T>): Promise<T> => {
    if (active >= limit) {
      if (options.waitMs === 0 || queue.length >= maxWaiters) throw new ExtractionBusyError();
      await new Promise<void>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const grant = () => { clearTimeout(timer); resolve(); };
        const waiter = { grant, interactive: options.interactive };
        const background = options.interactive ? queue.findIndex((item) => !item.interactive) : -1;
        queue.splice(background < 0 ? queue.length : background, 0, waiter);
        if (options.waitMs !== undefined) timer = setTimeout(() => {
          queue.splice(queue.indexOf(waiter), 1);
          reject(new ExtractionBusyError());
        }, options.waitMs);
      });
    } else active++;
    try { return await work(); }
    finally {
      const next = queue.shift();
      if (next) next.grant();
      else active--;
    }
  };
}
const parserAdmission = admission(1);
const requestAdmission = admission(3);
// Only one background source is loaded at a time. Waiting jobs hold no buffers;
// durable jobs time out, while inline jobs must wait because no runner retries them.
const backgroundAdmission = admission(1, Infinity);

/** Reserve only the parser; source I/O belongs outside this slot. */
export function withExtractionSlot<T>(
  options: AdmissionOptions,
  work: (extract: ExtractInSlot) => Promise<T>,
): Promise<T> {
  return parserAdmission(options, () => work(extractInChild));
}

function queuedExtraction<K extends ExtractionOp>(op: K, bytes: ArrayBuffer, options?: { fileType?: string }): Promise<Result<K>> {
  return withExtractionSlot<Result<K>>({ interactive: true }, (extract) => extract(op, bytes, options));
}

/** Background I/O cannot block interactive parsing or fill its admission queue. */
export function withBackgroundExtraction<T>(
  options: { waitMs?: number },
  work: (extract: ExtractInSlot) => Promise<T>,
): Promise<T> {
  const started = Date.now();
  return backgroundAdmission(options, () => {
    const waitMs = options.waitMs === undefined ? undefined : Math.max(0, options.waitMs - (Date.now() - started));
    const extract: ExtractInSlot = (op, bytes, parseOptions) =>
      withExtractionSlot({ waitMs }, (parse) => parse(op, bytes, parseOptions));
    return work(extract);
  });
}

/** Three interactive sources may download/parse concurrently, matching tabular
 * row concurrency. Only the actual parser call takes the single parser slot. */
export function withExtractionRequest<T>(work: (extract: ExtractInSlot) => Promise<T>): Promise<T> {
  return requestAdmission({}, () => work(queuedExtraction));
}

export function runIsolatedExtraction<K extends ExtractionOp>(
  op: K,
  loadSource: () => Promise<ArrayBuffer | null>,
  options: { fileType?: string } = {},
): Promise<Result<K>> {
  return withExtractionRequest<Result<K>>(async (extract): Promise<Result<K>> => {
    const source = await loadSource();
    if (!source) throw new Error("document_text_source_unavailable");
    return extract(op, source, options);
  });
}
