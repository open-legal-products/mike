import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { chown } from "node:fs/promises";
import { Document, Packer, Paragraph } from "docx";
import JSZip from "jszip";
import * as XLSX from "xlsx";
import {
  EXTRACTION_MAX_BYTES,
  ExtractionLimitError,
  runIsolatedExtraction,
  stopExtractionProcess,
} from "../isolated";
import { ExtractionParseError } from "../failure";
import { extractionMemoryMb, extractionTimeoutMs } from "../limits";
import { KILL_CONFIRM_MS } from "../parserUser";
import { diagnosticErrorTags } from "../../observability/sentryPrivacy";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});
vi.mock("../../convert", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../convert")>();
  return { ...actual, sofficeJail: vi.fn(actual.sofficeJail), docxToPdf: vi.fn(actual.docxToPdf) };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, chown: vi.fn(actual.chown) };
});

beforeEach(() => {
  vi.mocked(spawn).mockClear();
  vi.stubEnv("EXTRACTION_ISOLATION", "on");
});
afterEach(async () => { await stopExtractionProcess(); vi.unstubAllEnvs(); });

function workbook(): ArrayBuffer {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.aoa_to_sheet([["Item", "Amount"], ["Rent", 1200]]),
    "Budget",
  );
  const buffer = XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
  return Uint8Array.from(buffer).buffer;
}

function onePagePdf(): ArrayBuffer {
  const content = "BT /F1 12 Tf 72 720 Td (Case No. 24CV-1234) Tj ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let pdf = "%PDF-1.7\n";
  const offsets: number[] = [];
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xrefOffset = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Uint8Array.from(Buffer.from(pdf, "binary")).buffer;
}

describe("runIsolatedExtraction", () => {
  it("parses on the parser process and returns the parser's result", async () => {
    vi.stubEnv("MIKE_OFFICE_LAUNCHER", "/usr/local/bin/mike-soffice");
    const text = await runIsolatedExtraction("spreadsheet", async () => workbook());
    expect(text).toContain("## Sheet: Budget");
    expect(text).toContain("| 2 | Rent | 1200 |");
    expect(vi.mocked(spawn).mock.calls[0]?.[2]?.env?.MIKE_OFFICE_LAUNCHER)
      .toBe("/usr/local/bin/mike-soffice");
  });

  it("reuses a warm process and recycles it after 200 files", async () => {
    const source = workbook();
    for (let index = 0; index < 200; index++) {
      await expect(runIsolatedExtraction("spreadsheet", async () => source)).resolves.toContain("Rent");
    }
    expect(spawn).toHaveBeenCalledTimes(1);
    await expect(runIsolatedExtraction("spreadsheet", async () => source)).resolves.toContain("Rent");
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  // pdfjs must load successfully inside the parser subprocess.
  it("reads a PDF on the parser process", async () => {
    await expect(runIsolatedExtraction("pdfForModel", async () => onePagePdf())).resolves.toContain("Case No. 24CV-1234");
    await expect(
      runIsolatedExtraction("documentText", async () => onePagePdf(), { fileType: "pdf" }),
    ).resolves.toMatchObject({ text: expect.stringContaining("24CV-1234"), textlessPageCount: 0 });
  });

  // A thrown Error crosses IPC as data. The parent used to rebuild it as a
  // bare Error(message), so every unreadable PDF reached Sentry kindless
  // and its job could not tell a corrupt file from a transient fault.
  it("rebuilds a parser's typed failure, with its kind, on the parent side", async () => {
    const corrupt = Uint8Array.from(Buffer.from("%PDF-1.7\nnot really a pdf")).buffer;
    const error = await runIsolatedExtraction("documentText", async () => corrupt, { fileType: "pdf" })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ExtractionParseError);
    expect(diagnosticErrorTags(error)).toMatchObject({ error_kind: "extraction.pdf_parse_failed" });
  });

  // A converter that cannot be started says nothing about the bytes: the
  // child sees spawn's ENOENT, and the parent must not call it a parse
  // failure, or the job fails a valid .doc on its first attempt.
  it.skipIf(process.platform === "win32")("keeps a converter that could not start retryable, with its errno", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mike-soffice-"));
    try {
      // Executable, so the access check passes; its interpreter is missing,
      // so the exec itself fails with ENOENT, as a deleted binary would.
      const soffice = path.join(dir, "soffice");
      writeFileSync(soffice, "#!/nonexistent/interpreter\n");
      chmodSync(soffice, 0o755);
      vi.stubEnv("SOFFICE_BINARY_PATH", soffice);
      const error = await runIsolatedExtraction("documentText", async () => Uint8Array.from(Buffer.from("{\\rtf1 legacy doc bytes}")).buffer, { fileType: "doc" })
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(ExtractionParseError);
      expect(diagnosticErrorTags(error)).toMatchObject({ error_kind: "conversion.unavailable", failure_code: "ENOENT" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // On Linux the parser is launched through prlimit; a host without it got a
  // bare spawn ENOENT that named neither the parser nor the missing launcher.
  it("names a parser that could not be started, keeping it retryable with its errno", async () => {
    const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    vi.mocked(spawn).mockImplementationOnce(((_command: string, args: string[], options: object) =>
      actual.spawn(path.join(tmpdir(), "mike-missing-launcher", "prlimit"), args, options)) as unknown as typeof spawn);
    const error = await runIsolatedExtraction("spreadsheet", async () => workbook()).catch((caught: unknown) => caught);
    expect(error).not.toBeInstanceOf(ExtractionParseError);
    expect(diagnosticErrorTags(error)).toMatchObject({ error_kind: "extraction.parser_unavailable", failure_code: "ENOENT" });
    await expect(runIsolatedExtraction("spreadsheet", async () => workbook())).resolves.toContain("Rent");
  });

  // An OOM-killer SIGKILL and a native crash looked identical without the signal.
  it.skipIf(process.platform === "win32")("records the signal that killed the parser mid-parse", async () => {
    const pending = runIsolatedExtraction("spreadsheet", async () => workbook()).catch((caught: unknown) => caught);
    await vi.waitFor(() => expect(spawn).toHaveBeenCalled());
    (vi.mocked(spawn).mock.results.at(-1)!.value as ChildProcess).kill("SIGKILL");
    const error = await pending;
    expect(error).not.toBeInstanceOf(ExtractionLimitError);
    expect(diagnosticErrorTags(error)).toMatchObject({ error_kind: "extraction.process_exited", failure_code: "SIGKILL" });
  });

  it("keeps packaged Electron parser children in Node mode without inheriting credentials", async () => {
    const original = Object.getOwnPropertyDescriptor(process.versions, "electron");
    Object.defineProperty(process.versions, "electron", { value: "38.8.6", configurable: true });
    vi.stubEnv("ELECTRON_RUN_AS_NODE", "0");
    vi.stubEnv("NODE_OPTIONS", "--invalid-parser-option");
    vi.stubEnv("ANTHROPIC_API_KEY", "synthetic-key-must-not-reach-parser");
    try {
      await expect(runIsolatedExtraction("pdfForModel", async () => onePagePdf())).resolves.toContain("24CV-1234");
      const env = vi.mocked(spawn).mock.calls.at(-1)?.[2]?.env;
      expect(env?.ELECTRON_RUN_AS_NODE).toBe("1");
      expect(env).not.toHaveProperty("NODE_OPTIONS");
      expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
    } finally {
      if (original) Object.defineProperty(process.versions, "electron", original);
      else delete process.versions.electron;
    }
  });

  it.skipIf(process.platform === "win32")("starts the parser as EXTRACTION_USER_ID, sharing only its scratch directory", async () => {
    // Taking another user needs root: the real group change and user
    // switch are checked in the backend image; here the parser
    // starts as this user with the options the backend chose.
    vi.stubEnv("EXTRACTION_USER_ID", "10001");
    const root = vi.spyOn(process, "getuid").mockReturnValue(0);
    vi.mocked(chown).mockResolvedValueOnce();
    const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    vi.mocked(spawn).mockImplementationOnce(((command: string, args: string[], { uid: _uid, gid: _gid, ...options }: object & { uid?: number; gid?: number }) =>
      actual.spawn(command, args, options)) as unknown as typeof spawn);
    await expect(runIsolatedExtraction("pdfForModel", async () => onePagePdf())).resolves.toContain("24CV-1234");
    const options = vi.mocked(spawn).mock.calls.at(-1)?.[2];
    expect(options).toMatchObject({ uid: 10001, gid: 10001 });
    expect(options?.env?.HOME).toBe(options?.env?.TMPDIR);
    expect(chown).toHaveBeenCalledWith(options?.env?.TMPDIR, -1, 10001);
    root.mockRestore();
  });

  it.skipIf(process.platform === "win32")("removes the scratch directory when the parser cannot be given it", async () => {
    vi.stubEnv("EXTRACTION_USER_ID", "10001");
    const root = vi.spyOn(process, "getuid").mockReturnValue(0);
    vi.mocked(chown).mockRejectedValueOnce(Object.assign(new Error("EPERM"), { code: "EPERM" }));
    const error = await runIsolatedExtraction("pdfForModel", async () => onePagePdf()).catch((caught: unknown) => caught);
    root.mockRestore();
    expect(diagnosticErrorTags(error)).toMatchObject({ error_kind: "extraction.parser_unavailable", failure_code: "EPERM" });
    const scratch = String(vi.mocked(chown).mock.calls.at(-1)?.[0]);
    expect(path.basename(scratch)).toMatch(/^mike-extraction-/);
    expect(existsSync(scratch)).toBe(false);
  });

  // Never as the backend's own user: with neither root nor the image's
  // helper, the parser is unavailable, and nothing is started or left behind.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("refuses a parser user it cannot switch to", async () => {
    vi.stubEnv("EXTRACTION_USER_ID", "10001");
    vi.stubEnv("MIKE_PARSER_HELPER", "");
    vi.mocked(chown).mockClear();
    await expect(runIsolatedExtraction("pdfForModel", async () => onePagePdf())).rejects.toMatchObject({ kind: "extraction.parser_unavailable" });
    expect(spawn).not.toHaveBeenCalled();
    expect(chown).not.toHaveBeenCalled();
  });

  // The backend image runs the backend as mike-backend, which cannot start a
  // process as another user or signal one: its setuid helper does both. The
  // real switch is checked in the image (scripts/test-backend-user.cjs); here
  // a stand-in helper runs the parser as this user.
  describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)("through the backend image's helper", () => {
    let directory: string;
    let log: string;
    beforeEach(() => {
      directory = mkdtempSync(path.join(tmpdir(), "mike-parser-helper-"));
      log = path.join(directory, "log");
      vi.stubEnv("EXTRACTION_USER_ID", "10001");
    });
    afterEach(async () => {
      await stopExtractionProcess();
      rmSync(directory, { recursive: true, force: true });
    });

    function helper(body: string): string {
      const file = path.join(directory, "mike-as-parser");
      writeFileSync(file, `#!/bin/sh\necho "$*" >> "${log}"\n${body}\n`);
      chmodSync(file, 0o755);
      vi.stubEnv("MIKE_PARSER_HELPER", file);
      return file;
    }

    const entry = path.join(__dirname, "..", "process.ts");
    const parse = `  parser) exec "${process.execPath}" --disable-wasm-trap-handler --max-old-space-size="$2" --require "${require.resolve("tsx/cjs")}" "${entry}" ;;`;
    const remove = '  remove) find "$2" -mindepth 1 -delete ;;';

    it("starts the parser through the helper, which also stops it and its process group", async () => {
      const fake = helper(['case "$1" in', parse, '  kill) kill -9 -"$2" ;;', remove, "esac"].join("\n"));
      vi.mocked(chown).mockResolvedValueOnce();
      await expect(runIsolatedExtraction("pdfForModel", async () => onePagePdf())).resolves.toContain("24CV-1234");
      const [command, args, options] = vi.mocked(spawn).mock.calls.at(-1)!;
      expect([command, ...args].slice(-3)).toEqual([fake, "parser", String(extractionMemoryMb())]);
      expect(options).not.toHaveProperty("uid");
      expect(options?.env).not.toHaveProperty("EXTRACTION_USER_ID");
      expect(options?.env).not.toHaveProperty("MIKE_PARSER_HELPER");
      expect(chown).toHaveBeenCalledWith(options?.env?.TMPDIR, -1, 10001);
      const { pid } = vi.mocked(spawn).mock.results.at(-1)!.value as ChildProcess;
      await stopExtractionProcess();
      await vi.waitFor(() => expect(readFileSync(log, "utf8")).toContain(`kill ${pid}\n`));
      expect(existsSync(options!.env!.TMPDIR!)).toBe(false);
    });

    it("frees the parser slot when the helper cannot kill the parser", async () => {
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      // At the process limit, say: the kill never happens.
      helper(['case "$1" in', parse, "  kill) exit 1 ;;", remove, "esac"].join("\n"));
      vi.mocked(chown).mockResolvedValue();
      vi.stubEnv("EXTRACTION_TIMEOUT_MS", "1");
      const started = Date.now();
      await expect(runIsolatedExtraction("pdfForModel", async () => onePagePdf())).rejects.toBeInstanceOf(ExtractionLimitError);
      const parsers = () => vi.mocked(spawn).mock.calls
        .map(([, args], index) => (args?.includes("parser") ? (vi.mocked(spawn).mock.results[index]!.value as ChildProcess).pid : undefined))
        .filter((pid) => pid !== undefined);
      const [stuck] = parsers() as [number];
      try {
        expect(Date.now() - started).toBeLessThan(KILL_CONFIRM_MS + 10_000);
        expect(errors.mock.calls).toEqual(expect.arrayContaining([
          ["[parser-user]", "The parser user's process group could not be killed", { pid: stuck, reason: expect.stringMatching(/exited with 1$/) }],
          ["[extraction]", "The parser did not exit after it was killed", { pid: stuck, waitedMs: KILL_CONFIRM_MS }],
        ]));
        // The next parse gets a new parser.
        helper(['case "$1" in', parse, '  kill) kill -9 -"$2" ;;', remove, "esac"].join("\n"));
        vi.stubEnv("EXTRACTION_TIMEOUT_MS", "60000");
        await expect(runIsolatedExtraction("pdfForModel", async () => onePagePdf())).resolves.toContain("24CV-1234");
        expect(parsers()).toEqual([stuck, expect.any(Number)]);
        expect(() => process.kill(stuck, 0)).not.toThrow();
      } finally {
        try { process.kill(-stuck, "SIGKILL"); } catch { /* already gone */ }
        vi.mocked(chown).mockReset();
        errors.mockRestore();
      }
    }, 40_000);

    it("reports a helper that cannot switch users as the parser being unavailable, with its reason", async () => {
      helper('echo "mike-as-parser: the container runs with no-new-privileges" >&2\nexit 125');
      vi.mocked(chown).mockResolvedValueOnce();
      const error = await runIsolatedExtraction("spreadsheet", async () => workbook()).catch((caught: unknown) => caught);
      expect(diagnosticErrorTags(error)).toMatchObject({ error_kind: "extraction.parser_unavailable" });
      expect((error as Error).message).toMatch(/own user.*no-new-privileges/s);
    });

    it("reports a backend that cannot share the scratch directory as the parser being unavailable", async () => {
      helper("exit 0");
      vi.mocked(chown).mockRejectedValueOnce(Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" }));
      const error = await runIsolatedExtraction("spreadsheet", async () => workbook()).catch((caught: unknown) => caught);
      expect(diagnosticErrorTags(error)).toMatchObject({ error_kind: "extraction.parser_unavailable", failure_code: "EPERM" });
      expect(spawn).not.toHaveBeenCalled();
    });
  });

  it("starts the parser as the backend's own user when EXTRACTION_USER_ID is not set", async () => {
    await expect(runIsolatedExtraction("pdfForModel", async () => onePagePdf())).resolves.toContain("24CV-1234");
    expect(vi.mocked(spawn).mock.calls.at(-1)?.[2]).not.toHaveProperty("uid");
  });

  // The parser's user cannot confine LibreOffice, so where there is a jail the
  // backend converts a legacy file and the parser only reads the PDF.
  it("converts a legacy file in the backend when LibreOffice has a jail", async () => {
    const convert = await import("../../convert.js");
    vi.mocked(convert.sofficeJail).mockResolvedValue("/jail");
    vi.mocked(convert.docxToPdf).mockImplementation(async () => Buffer.from(onePagePdf()));
    try {
      const legacy = async () => Uint8Array.from(Buffer.from("legacy bytes")).buffer;
      await expect(runIsolatedExtraction("legacyOfficeText", legacy)).resolves.toContain("24CV-1234");
      await expect(runIsolatedExtraction("documentText", legacy, { fileType: "ppt" })).resolves.toMatchObject({ text: expect.stringContaining("24CV-1234") });
      await expect(runIsolatedExtraction("documentMarkdown", legacy, { fileType: "doc" })).resolves.toContain("24CV-1234");
      expect(convert.docxToPdf).toHaveBeenCalledTimes(3);
      // Under the parser's own deadline and memory limit, not the upload's.
      expect(vi.mocked(convert.docxToPdf).mock.calls[0][1]).toEqual({ timeoutMs: extractionTimeoutMs(), memoryMb: extractionMemoryMb() });
      // A file the parser reads itself is not converted.
      await expect(runIsolatedExtraction("pdfForModel", async () => onePagePdf())).resolves.toContain("24CV-1234");
      expect(convert.docxToPdf).toHaveBeenCalledTimes(3);

      vi.mocked(convert.docxToPdf).mockRejectedValueOnce(new convert.ConversionError("conversion.timeout", "timed out"));
      await expect(runIsolatedExtraction("legacyOfficeText", legacy)).rejects.toBeInstanceOf(ExtractionLimitError);
      vi.mocked(convert.docxToPdf).mockRejectedValueOnce(new convert.ConversionError("conversion.failed", "failed"));
      const failure = await runIsolatedExtraction("legacyOfficeText", legacy).catch((error: unknown) => error);
      expect(diagnosticErrorTags(failure)).toMatchObject({ error_kind: "conversion.failed" });

      // A jail the backend cannot use fails the extraction; the parser is
      // not asked to convert the file outside it.
      vi.mocked(convert.sofficeJail).mockRejectedValueOnce(new convert.ConversionError("conversion.unavailable", "no jail"));
      vi.mocked(spawn).mockClear();
      const refused = await runIsolatedExtraction("legacyOfficeText", legacy).catch((error: unknown) => error);
      expect(diagnosticErrorTags(refused)).toMatchObject({ error_kind: "conversion.unavailable" });
      expect(convert.docxToPdf).toHaveBeenCalledTimes(5);
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      const actual = await vi.importActual<typeof import("../../convert")>("../../convert");
      vi.mocked(convert.sofficeJail).mockImplementation(actual.sofficeJail);
      vi.mocked(convert.docxToPdf).mockImplementation(actual.docxToPdf);
    }
  });

  it("does not forward an ambient Electron flag from ordinary Node", async () => {
    vi.stubEnv("ELECTRON_RUN_AS_NODE", "1");
    await expect(runIsolatedExtraction("pdfForModel", async () => onePagePdf())).resolves.toContain("24CV-1234");
    expect(vi.mocked(spawn).mock.calls.at(-1)?.[2]?.env).not.toHaveProperty("ELECTRON_RUN_AS_NODE");
  });

  it.skipIf(!existsSync("/usr/bin/soffice"))("converts Office content using real LibreOffice inside the bounded process", async () => {
    const doc = new Document({ sections: [{ children: [new Paragraph("Synthetic lease clause 721")] }] });
    const buffer = await Packer.toBuffer(doc);
    // Repeated conversions must work inside the same bounded parser.
    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(runIsolatedExtraction("legacyOfficeText", async () => Uint8Array.from(buffer).buffer)).resolves.toContain("Synthetic lease clause 721");
    }
  });

  it("passes a parser's own failure through as an ordinary error", async () => {
    const failure = runIsolatedExtraction("documentText", async () => workbook(), {
      fileType: "exe",
    });
    await expect(failure).rejects.toThrow("document_text_unsupported_format");
    await expect(failure).rejects.not.toBeInstanceOf(ExtractionLimitError);
  });

  // A cold process takes far longer than 1 ms just to load the parsers.
  it("stops a parse that runs past the timeout, then recovers on a fresh process", async () => {
    vi.stubEnv("EXTRACTION_TIMEOUT_MS", "1");
    await expect(
      runIsolatedExtraction("spreadsheet", async () => workbook()),
    ).rejects.toBeInstanceOf(ExtractionLimitError);
    vi.stubEnv("EXTRACTION_TIMEOUT_MS", "60000");
    await expect(
      runIsolatedExtraction("spreadsheet", async () => workbook()),
    ).resolves.toContain("Rent");
  });

  it("stops a parse that runs out of memory, then recovers on a fresh process", async () => {
    // Linux refuses startup via its OS limit. Heap-only platforms need enough
    // memory to start V8 and reach its OOM handler instead of crashing Node.
    vi.stubEnv("EXTRACTION_MAX_MEMORY_MB", process.platform === "linux" ? "4" : "16");
    await expect(
      runIsolatedExtraction("spreadsheet", async () => workbook()),
    ).rejects.toBeInstanceOf(ExtractionLimitError);
    vi.stubEnv("EXTRACTION_MAX_MEMORY_MB", "1024");
    await expect(
      runIsolatedExtraction("spreadsheet", async () => workbook()),
    ).resolves.toContain("Rent");
  });

  it("rejects excessive UTF-8 output from a small compressed file and recovers", async () => {
    const zip = new JSZip();
    // Six million characters, but eighteen MiB of UTF-8 output.
    zip.file("ppt/slides/slide1.xml", `<a:t>${"€".repeat(6 * 1024 * 1024)}</a:t>`);
    const compressed = await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
    expect(compressed.byteLength).toBeLessThan(100_000);
    await expect(runIsolatedExtraction("presentation", async () => Uint8Array.from(compressed).buffer)).rejects.toBeInstanceOf(ExtractionLimitError);
    await expect(runIsolatedExtraction("spreadsheet", async () => workbook())).resolves.toContain("Rent");
  });

  it("refuses a file over the size backstop without starting a parse", async () => {
    await expect(
      runIsolatedExtraction(
        "spreadsheet",
        async () => new ArrayBuffer(EXTRACTION_MAX_BYTES + 1),
      ),
    ).rejects.toBeInstanceOf(ExtractionLimitError);
  });
});
