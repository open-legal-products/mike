import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import JSZip from "jszip";
import { Document, Packer, Paragraph } from "docx";
import { spawn, type ChildProcess } from "node:child_process";
import { chown } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { extractGoogleDriveBinary } from "../googleDriveExtract";
import { GoogleDriveUserError } from "../googleDriveHttp";
import { stopExtractionProcess } from "../../extraction/isolated";
import { diagnosticErrorTags } from "../../observability/sentryPrivacy";

vi.mock("node:child_process", async (importOriginal) => {
    const actual = await importOriginal<typeof import("node:child_process")>();
    return { ...actual, spawn: vi.fn(actual.spawn) };
});
vi.mock("node:fs/promises", async (importOriginal) => {
    const actual = await importOriginal<typeof import("node:fs/promises")>();
    return { ...actual, chown: vi.fn(actual.chown) };
});

const DOCX_MIME =
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

const directories: string[] = [];
async function fixture(bytes: Buffer) {
    const directory = await mkdtemp(
        path.join(os.tmpdir(), "drive-parser-test-"),
    );
    directories.push(directory);
    const filename = path.join(directory, "file");
    await writeFile(filename, bytes);
    return filename;
}
beforeEach(() => {
    vi.mocked(spawn).mockClear();
    vi.stubEnv("EXTRACTION_ISOLATION", "on");
});
afterEach(async () => {
    await stopExtractionProcess();
    vi.unstubAllEnvs();
    await Promise.all(
        directories
            .splice(0)
            .map((d) => rm(d, { recursive: true, force: true })),
    );
});

function onePagePdf(): Buffer {
    const content = "BT /F1 12 Tf 72 720 Td (MIKE434 payment 17 days) Tj ET";
    const objects = [
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
        `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ];
    let pdf = "%PDF-1.7\n";
    const offsets = [0];
    objects.forEach((object, i) => {
        offsets.push(Buffer.byteLength(pdf));
        pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
    });
    const xref = Buffer.byteLength(pdf);
    pdf += `xref\n0 6\n0000000000 65535 f \n`;
    for (const offset of offsets.slice(1))
        pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
    pdf += `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return Buffer.from(pdf);
}

/** A parser that starts and never answers. */
async function stallNextParser(): Promise<void> {
    const actual = await vi.importActual<typeof import("node:child_process")>(
        "node:child_process",
    );
    vi.mocked(spawn).mockImplementationOnce(((
        _command: string,
        _args: string[],
        options: object,
    ) =>
        actual.spawn(
            process.execPath,
            ["-e", "setInterval(() => {}, 1000)"],
            options,
        )) as unknown as typeof spawn);
}

describe("isolated Google Drive document parsing", () => {
    it("extracts a real DOCX on the parser process", async () => {
        const doc = new Document({
            sections: [
                {
                    children: [
                        new Paragraph("MIKE434 liability cap USD 43,210"),
                    ],
                },
            ],
        });
        const filename = await fixture(await Packer.toBuffer(doc));
        expect(await extractGoogleDriveBinary(filename, DOCX_MIME)).toContain(
            "USD 43,210",
        );
        expect(spawn).toHaveBeenCalledTimes(1);
    });
    it("extracts a real PDF on the parser process", async () => {
        expect(
            await extractGoogleDriveBinary(
                await fixture(onePagePdf()),
                "application/pdf",
            ),
        ).toContain("payment 17 days");
        expect(spawn).toHaveBeenCalledTimes(1);
    });
    it("rejects expanded DOCX content above the configured budget", async () => {
        vi.stubEnv("GOOGLE_DRIVE_DOCX_EXPANDED_MB", "1");
        const zip = new JSZip();
        zip.file("word/document.xml", "x".repeat(2 * 1024 * 1024));
        const filename = await fixture(
            await zip.generateAsync({
                type: "nodebuffer",
                compression: "DEFLATE",
            }),
        );
        await expect(
            extractGoogleDriveBinary(filename, DOCX_MIME),
        ).rejects.toThrow(/processing limits/);
        // The same archive is read when the budget allows it.
        vi.stubEnv("GOOGLE_DRIVE_DOCX_EXPANDED_MB", "300");
        const doc = new Document({
            sections: [{ children: [new Paragraph("within budget")] }],
        });
        await expect(
            extractGoogleDriveBinary(
                await fixture(await Packer.toBuffer(doc)),
                DOCX_MIME,
            ),
        ).resolves.toContain("within budget");
    });
    it("returns a controlled failure for malformed DOCX without leaking parser details", async () => {
        await expect(
            extractGoogleDriveBinary(
                await fixture(Buffer.from("bad zip secret-sentinel")),
                "docx",
            ),
        ).rejects.toThrow(
            "This Drive file could not be read within the processing limits. Open it in Google Drive.",
        );
    });

    it.skipIf(process.platform === "win32")(
        "starts the parser as EXTRACTION_USER_ID, without the backend's environment",
        async () => {
            // Taking another user needs root (or the image's helper): the
            // real switch, and that this user cannot read the backend's
            // environment, are checked in the backend image
            // (scripts/test-drive-extraction-user.cjs).
            vi.stubEnv("EXTRACTION_USER_ID", "10001");
            const root = vi.spyOn(process, "getuid").mockReturnValue(0);
            vi.stubEnv("GOOGLE_DRIVE_OAUTH_CLIENT_SECRET", "never-send-to-parser");
            vi.stubEnv("SUPABASE_SECRET_KEY", "never-send-to-parser");
            vi.mocked(chown).mockResolvedValueOnce();
            const actual = await vi.importActual<
                typeof import("node:child_process")
            >("node:child_process");
            vi.mocked(spawn).mockImplementationOnce(((
                command: string,
                args: string[],
                {
                    uid: _uid,
                    gid: _gid,
                    ...options
                }: object & { uid?: number; gid?: number },
            ) => actual.spawn(command, args, options)) as unknown as typeof spawn);
            try {
                await expect(
                    extractGoogleDriveBinary(
                        await fixture(onePagePdf()),
                        "application/pdf",
                    ),
                ).resolves.toContain("payment 17 days");
            } finally {
                root.mockRestore();
            }
            const call = vi.mocked(spawn).mock.calls.at(-1);
            expect(call?.[2]).toMatchObject({ uid: 10001, gid: 10001 });
            expect(JSON.stringify(call)).not.toContain("never-send-to-parser");
        },
    );

    it("stops a stalled parser at the Drive deadline, then reads the next file on a fresh one", async () => {
        vi.stubEnv("GOOGLE_DRIVE_PARSE_TIMEOUT_SECONDS", "1");
        await stallNextParser();
        const started = Date.now();
        await expect(
            extractGoogleDriveBinary(
                await fixture(onePagePdf()),
                "application/pdf",
            ),
        ).rejects.toThrow(/processing limits/);
        expect(Date.now() - started).toBeLessThan(10_000);
        const stalled = vi.mocked(spawn).mock.results.at(-1)!
            .value as ChildProcess;
        expect(stalled.signalCode).toBe("SIGKILL");
        vi.stubEnv("GOOGLE_DRIVE_PARSE_TIMEOUT_SECONDS", "60");
        await expect(
            extractGoogleDriveBinary(
                await fixture(onePagePdf()),
                "application/pdf",
            ),
        ).resolves.toContain("payment 17 days");
    });

    it("holds two files at most, and frees both places afterwards", async () => {
        vi.stubEnv("GOOGLE_DRIVE_PARSE_TIMEOUT_SECONDS", "1");
        await stallNextParser();
        const filename = await fixture(onePagePdf());
        const read = () => extractGoogleDriveBinary(filename, "application/pdf");
        const first = read().catch((error: unknown) => error);
        const second = read().catch((error: unknown) => error);
        await expect(read()).rejects.toThrow(/busy/);
        expect(await first).toBeInstanceOf(GoogleDriveUserError);
        // Waiting for the one parser also ends at the deadline.
        expect(await second).toBeInstanceOf(GoogleDriveUserError);
        vi.stubEnv("GOOGLE_DRIVE_PARSE_TIMEOUT_SECONDS", "60");
        await expect(Promise.all([read(), read()])).resolves.toEqual([
            expect.stringContaining("payment 17 days"),
            expect.stringContaining("payment 17 days"),
        ]);
    });

    it("reports a parser that could not be started as the operator's failure, not the file's", async () => {
        const actual = await vi.importActual<
            typeof import("node:child_process")
        >("node:child_process");
        vi.mocked(spawn).mockImplementationOnce(((
            _command: string,
            args: string[],
            options: object,
        ) =>
            actual.spawn(
                path.join(os.tmpdir(), "mike-missing-launcher", "prlimit"),
                args,
                options,
            )) as unknown as typeof spawn);
        const error = await extractGoogleDriveBinary(
            await fixture(onePagePdf()),
            "application/pdf",
        ).catch((caught: unknown) => caught);
        expect(error).not.toBeInstanceOf(GoogleDriveUserError);
        expect(diagnosticErrorTags(error)).toMatchObject({
            error_kind: "extraction.parser_unavailable",
        });
    });
});

it("returns one character past the text budget, so the caller can report truncation", async () => {
    const doc = new Document({
        sections: [{ children: [new Paragraph("x".repeat(100_000))] }],
    });
    const text = await extractGoogleDriveBinary(
        await fixture(await Packer.toBuffer(doc)),
        DOCX_MIME,
    );
    expect(text.length).toBe(60_001);
});
