import { beforeEach, describe, expect, it, vi } from "vitest";
import JSZip from "jszip";
import { setStorageAdapter, StorageOperationError } from "../../../lib/storage";
import type { DbJob } from "../../../lib/dbq/types";

vi.mock("../../../lib/access", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../lib/access")>()),
  createDocumentAccessChecker: () => async () => ({ ok: true }),
}));
vi.mock("../../../lib/documentVersions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../lib/documentVersions")>()),
  attachActiveVersionPaths: async (_db: unknown, docs: Array<Record<string, unknown>>) => {
    for (const doc of docs) Object.assign(doc, { storage_path: `${doc.id}.docx`, filename: `${doc.id}.docx`, active_version_number: 1, source: "upload" });
    return docs;
  },
}));
import { handleExportBuild } from "../exportBuild";

const download = vi.fn<(key: string) => Promise<ArrayBuffer | null>>();
const upload = vi.fn<(key: string, bytes: ArrayBuffer, contentType: string) => Promise<void>>();
const job: DbJob = {
  id: "export-1", kind: "export.build",
  payload: { userId: "u1", type: "documents-zip", document_ids: ["d1", "d2"] },
  status: "running", attempts: 1, max_attempts: 3, run_at: "", claimed_at: null,
  finished_at: null, last_error: null, dedupe_key: null, result: null, created_at: "",
};
/** The export's own db_jobs row as the build ends; null once deleted. */
let jobRow: { payload: Record<string, unknown> } | null = { payload: {} };
const db = {
  from: (table: string) => table === "db_jobs"
    ? { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: jobRow, error: null }) }) }) }
    : { select: () => ({ in: async () => ({ data: ["d1", "d2"].map(id => ({ id, user_id: "u1", project_id: null })), error: null }) }) },
};
const remove = vi.fn<(key: string) => Promise<void>>();

beforeEach(() => {
  download.mockReset().mockResolvedValue(new Uint8Array([1, 2, 3]).buffer);
  upload.mockReset().mockResolvedValue(undefined);
  remove.mockReset().mockResolvedValue(undefined);
  jobRow = { payload: {} };
  setStorageAdapter({ enabled: true, configurationHint: "test", downloadFile: download, uploadFile: upload, deleteFile: remove } as never);
});

describe("required document export reads", () => {
  it.each(["ECONNRESET", "AccessDenied"])("fails before publishing a partial ZIP when a selected document read fails with %s", async code => {
    download.mockResolvedValueOnce(new Uint8Array([1]).buffer).mockRejectedValueOnce(Object.assign(new Error("storage failure"), { code }));
    await expect(handleExportBuild(db as never, job)).rejects.toBeInstanceOf(StorageOperationError);
    expect(upload).not.toHaveBeenCalled();
  });

  it("publishes both selected files when their reads succeed", async () => {
    await expect(handleExportBuild(db as never, job)).resolves.toMatchObject({ filename: "documents.zip" });
    expect(upload).toHaveBeenCalledOnce();
    const zip = await JSZip.loadAsync(upload.mock.calls[0]![1]);
    expect(Object.keys(zip.files)).toEqual(["d1.docx", "d2.docx"]);
  });

  it.each([
    ["canceled", { payload: { canceled: true } }],
    ["deleted", null],
  ])("removes its file and ends without it when a delete %s it during the build", async (_how, row) => {
    jobRow = row;
    await expect(handleExportBuild(db as never, job)).rejects.toThrow(/canceled/);
    expect(upload).toHaveBeenCalledOnce();
    expect(remove).toHaveBeenCalledWith(upload.mock.calls[0]![0]);
  });
});
