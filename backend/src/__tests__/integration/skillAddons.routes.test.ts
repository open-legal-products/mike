import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { from, eq, downloadFile, uploadFile, deleteFile, docxToPdf, reportError } =
  vi.hoisted(() => ({
    from: vi.fn(),
    eq: vi.fn(),
    downloadFile: vi.fn(),
    uploadFile: vi.fn(),
    deleteFile: vi.fn(),
    docxToPdf: vi.fn(),
    reportError: vi.fn(),
  }));

vi.mock("../../lib/observability/sentry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/observability/sentry")>()),
  reportError,
}));

vi.mock("../../lib/supabase", () => ({
  createServerSupabase: () => ({ from, rpc: async (name: string, args: { p_document_id: string; p_version: Record<string, unknown> }) => {
    if (name === "get_skill_addon_asset_files") return from("mike_skill_assets");
    expect(name).toBe("create_document_version");
    return from("document_versions").insert({ ...args.p_version, document_id: args.p_document_id });
  } }),
}));

vi.mock("../../middleware/auth", () => ({
  requireAuth: (
    _req: unknown,
    res: { locals: Record<string, unknown> },
    next: () => void,
  ) => {
    res.locals.userId = "u1";
    next();
  },
}));

vi.mock("../../lib/storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/storage")>();
  return {
    ...actual,
    downloadFile,
    uploadFile,
    deleteFile,
  };
});

vi.mock("../../lib/convert", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/convert")>();
  return { ...actual, docxToPdf };
});

import { AppError } from "../../lib/appError";
import { skillAddonsRouter } from "../../modules/skills/skillAddons.routes";

function queryReturning(data: unknown[]) {
  const query: Record<string, unknown> = {};
  for (const method of ["select", "order", "in"]) {
    query[method] = vi.fn(() => query);
  }
  query.eq = eq.mockImplementation(() => query);
  query.then = (
    resolve: (value: unknown) => unknown,
    reject?: (error: unknown) => unknown,
  ) => Promise.resolve({ data, error: null }).then(resolve, reject);
  return query;
}

function singleQueryReturning(data: unknown) {
  const query: Record<string, unknown> = {};
  for (const method of ["select", "insert", "delete", "eq"]) {
    query[method] = vi.fn(() => query);
  }
  query.single = vi.fn(async () => ({ data, error: null }));
  query.maybeSingle = vi.fn(async () => ({ data, error: null }));
  query.then = (
    resolve: (value: unknown) => unknown,
    reject?: (error: unknown) => unknown,
  ) => Promise.resolve({ data, error: null }).then(resolve, reject);
  return query;
}

const app = express();
app.use(express.json());
app.use("/skill-addons", skillAddonsRouter);

describe("skill add-on catalog routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    downloadFile.mockResolvedValue(
      new TextEncoder().encode("reference").buffer,
    );
    uploadFile.mockResolvedValue(undefined);
    deleteFile.mockResolvedValue(undefined);
    docxToPdf.mockResolvedValue(Buffer.from("converted-pdf"));
  });

  it("lists only active add-ons and preserves the public addon_key field", async () => {
    from.mockImplementation((table: string) =>
      table === "mike_skills"
        ? queryReturning([
            {
              id: "c0a7a1e1-0000-4000-8000-000000000001",
              skill_key: "design-partner-draft",
              title: "Design Partner Draft",
              type: "assistant",
              active: true,
            },
          ])
        : queryReturning([
            {
              id: "reference-1",
              mike_skill_id: "c0a7a1e1-0000-4000-8000-000000000001",
              filename: "Precedent.docx",
              file_type: "docx",
              size_bytes: 42,
              created_at: "2026-08-28T00:00:00.000Z",
            },
          ]),
    );

    const response = await request(app).get("/skill-addons?type=assistant");

    expect(response.status).toBe(200);
    expect(response.body).toEqual([
      expect.objectContaining({
        id: "c0a7a1e1-0000-4000-8000-000000000001",
        addon_key: "design-partner-draft",
        title: "Design Partner Draft",
      }),
    ]);
    expect(response.body[0]).not.toHaveProperty("skill_key");
    expect(response.body[0].assets).toEqual([
      expect.objectContaining({
        id: "reference-1",
        filename: "Precedent.docx",
      }),
    ]);
    expect(eq).toHaveBeenCalledWith("distribution", "addon");
    expect(eq).toHaveBeenCalledWith("active", true);
    expect(eq).toHaveBeenCalledWith("type", "assistant");
  });

  // skill_addons.id is a uuid; a malformed id used to reach Postgres as
  // `uuid = 'nope'` (22P02) and, once lookup errors stopped being swallowed,
  // surfaced as a 500 where main answered 404. The router guards the param.
  it("answers 404, not 500, for a malformed add-on id on every route", async () => {
    for (const [method, path] of [
      ["get", "/skill-addons/nope"],
      ["post", "/skill-addons/nope/import"],
      ["get", "/skill-addons/nope/assets/reference-1/display"],
    ] as const) {
      const res = await request(app)[method](path);
      expect(res.status, `${method.toUpperCase()} ${path}`).toBe(404);
      expect(res.body).toEqual({ detail: "Add-on not found" });
    }
  });

  it("copies catalog assets into documents and document versions when imported", async () => {
    const insertedDocuments: unknown[] = [];
    const insertedVersions: unknown[] = [];
    from.mockImplementation((table: string) => {
      if (table === "mike_skills") {
        return singleQueryReturning({
          id: "c0a7a1e1-0000-4000-8000-000000000001",
          title: "Design Partner Draft",
          type: "assistant",
          prompt_md: "Draft from the precedent.",
          columns_config: null,
          language: "English",
          practice: "General Transactions",
          jurisdictions: ["General"],
        });
      }
      if (table === "skills") {
        return singleQueryReturning({
          id: "skill-1",
          user_id: "u1",
          title: "Design Partner Draft",
          type: "assistant",
          prompt_md: "Draft from the precedent.",
          columns_config: null,
          language: "English",
          practice: "General Transactions",
          jurisdictions: ["General"],
          created_at: "2026-08-28T00:00:00.000Z",
        });
      }
      if (table === "mike_skill_assets") {
        return queryReturning([
          {
            filename: "Precedent.docx",
            file_type: "docx",
            storage_path: "mike-workflows/c0a7a1e1-0000-4000-8000-000000000001/precedent.docx",
            size_bytes: 9,
          },
        ]);
      }
      if (table === "documents") {
        const query = singleQueryReturning(null);
        query.insert = vi.fn((value: unknown) => {
          insertedDocuments.push(value);
          return query;
        });
        query.update = vi.fn(() => query);
        return query;
      }
      if (table === "document_versions") {
        const query = singleQueryReturning(null);
        query.insert = vi.fn((value: unknown) => {
          insertedVersions.push(value);
          return query;
        });
        return query;
      }
      throw new Error(`Unexpected table ${table}`);
    });

    const response = await request(app).post(
      "/skill-addons/c0a7a1e1-0000-4000-8000-000000000001/import",
    );

    expect(response.status, JSON.stringify(response.body)).toBe(201);
    expect(downloadFile).toHaveBeenCalledWith(
      "mike-workflows/c0a7a1e1-0000-4000-8000-000000000001/precedent.docx",
    );
    // Only the .docx itself: EigenPal renders it, so no PDF rendition.
    expect(uploadFile).toHaveBeenCalledTimes(1);
    expect(insertedDocuments).toEqual([
      expect.objectContaining({
        skill_id: "skill-1",
        user_id: "u1",
        library_kind: "skill_asset",
      }),
    ]);
    expect(insertedVersions).toEqual([
      expect.objectContaining({
        filename: "Precedent.docx",
        file_type: "docx",
        version_number: 1,
        pdf_storage_path: null,
      }),
    ]);
    expect(docxToPdf).not.toHaveBeenCalled();
  });

  it("answers a fixed 500 for a failed asset copy and reports it once, with the cause", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const cause = Object.assign(new Error("bucket gone"), { name: "NoSuchKey" });
    downloadFile.mockRejectedValue(cause);
    from.mockImplementation((table: string) => {
      if (table === "mike_skills") {
        return singleQueryReturning({
          id: "c0a7a1e1-0000-4000-8000-000000000001",
          title: "Design Partner Draft",
          type: "assistant",
          prompt_md: "Draft from the precedent.",
          columns_config: null,
          language: "English",
          practice: "General Transactions",
          jurisdictions: ["General"],
        });
      }
      if (table === "skills") {
        return singleQueryReturning({ id: "skill-1", user_id: "u1" });
      }
      if (table === "mike_skill_assets") {
        return queryReturning([
          {
            filename: "Precedent.docx",
            file_type: "docx",
            storage_path: "mike-workflows/c0a7a1e1-0000-4000-8000-000000000001/precedent.docx",
            size_bytes: 9,
          },
        ]);
      }
      throw new Error(`Unexpected table ${table}`);
    });

    try {
      const response = await request(app).post(
        "/skill-addons/c0a7a1e1-0000-4000-8000-000000000001/import",
      );

      expect(response.status).toBe(500);
      expect(response.body).toEqual({ detail: "Failed to copy add-on assets" });
      // What failed travels under its kind with the storage error as the
      // cause; the response never learns more than the fixed detail.
      expect(reportError).toHaveBeenCalledTimes(1);
      const [reported] = reportError.mock.calls[0];
      expect(reported).toBeInstanceOf(AppError);
      expect(reported.kind).toBe("skills.addon_failed");
      expect(reported.cause).toBe(cause);
      // Logged as the reported object, so the console bridge files it once.
      expect(consoleError).toHaveBeenCalledWith(
        "[skill-addons] import failed",
        reported,
      );
    } finally {
      consoleError.mockRestore();
    }
  });

  function displayAsset(filename: string, fileType: string, storagePath: string) {
    from.mockImplementation((table: string) => {
      if (table === "mike_skills") {
        return singleQueryReturning({
          id: "c0a7a1e1-0000-4000-8000-000000000001",
          type: "assistant",
        });
      }
      if (table === "mike_skill_assets") {
        return singleQueryReturning({
          id: "reference-1",
          filename,
          file_type: fileType,
          storage_path: storagePath,
        });
      }
      throw new Error(`Unexpected table ${table}`);
    });
    return request(app).get(
      "/skill-addons/c0a7a1e1-0000-4000-8000-000000000001/assets/reference-1/display",
    );
  }

  it("streams a .pptx add-on asset as-is for the browser's PPTX viewer", async () => {
    const response = await displayAsset(
      "Deck.pptx",
      "pptx",
      "mike-workflows/c0a7a1e1-0000-4000-8000-000000000001/deck.pptx",
    );

    expect(response.status).toBe(200);
    expect(downloadFile).toHaveBeenCalledWith(
      "mike-workflows/c0a7a1e1-0000-4000-8000-000000000001/deck.pptx",
    );
    expect(docxToPdf).not.toHaveBeenCalled();
    expect(response.headers["content-type"]).toMatch(
      /^application\/vnd\.openxmlformats-officedocument\.presentationml\.presentation/,
    );
    expect(response.headers["content-disposition"]).toContain("Deck.pptx");
    // The stored bytes themselves ("reference"), not a rendition.
    expect(response.headers["content-length"]).toBe(String("reference".length));
  });

  it("converts a legacy .ppt add-on asset for PdfView", async () => {
    const response = await displayAsset(
      "Deck.ppt",
      "ppt",
      "mike-workflows/c0a7a1e1-0000-4000-8000-000000000001/deck.ppt",
    );

    expect(response.status).toBe(200);
    expect(docxToPdf).toHaveBeenCalledTimes(1);
    expect(response.headers["content-type"]).toMatch(/^application\/pdf/);
    expect(response.headers["content-disposition"]).toContain("Deck.pdf");
    expect(Buffer.from(response.body).toString()).toBe("converted-pdf");
  });
});
