import { mkdtemp, readdir, rm } from "fs/promises";
import { createServer, type Server } from "http";
import type { AddressInfo } from "net";
import { tmpdir } from "os";
import path from "path";
import JSZip from "jszip";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { diagnosticErrorTags } from "../observability/sentryPrivacy";
import { AppError } from "../appError";
import { SkillSourceError } from "../skillCatalogSource";
import {
  syncSkillCatalog,
  syncSkillCatalogOrKeepExisting,
  SkillAssetStorageRestrictedError,
} from "../skillCatalogSync";

const storage = vi.hoisted(() => ({
  enabled: true,
  uploadFile: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../storage", () => ({
  get storageEnabled() {
    return storage.enabled;
  },
  uploadFile: storage.uploadFile,
}));

const COMMIT = "b".repeat(40);

async function sourceArchive() {
  const zip = new JSZip();
  const archiveRoot = "mike-skills-test";
  const root = `${archiveRoot}/assistant-workflows/proofread`;
  zip.file(
    `${root}/SKILL.md`,
    `---
name: "proofread"
description: "Proofread documents"
license: "MIT"
metadata:
  version: "1.0.0"
  author: "Open Legal Products"
  language: "English"
  mike-display-name: "Proofread"
  mike-type: "assistant"
  mike-availability: "system"
  practice: "General Transactions"
  jurisdictions: "General"
---
Proofread the document.
`,
  );
  zip.file(`${root}/assets/template.docx`, Buffer.from("template"));
  for (const [key, title] of [
    ["compare-documents", "Compare Documents"],
    ["extract-key-terms", "Extract Key Terms"],
    ["draft-from-template", "Draft From Template"],
  ] as const) {
    zip.file(
      `${archiveRoot}/assistant-workflows/${key}/SKILL.md`,
      `---
name: "${key}"
description: "Test skill"
license: "MIT"
metadata:
  version: "1.0.0"
  author: "Open Legal Products"
  language: "English"
  mike-display-name: "${title}"
  mike-type: "assistant"
  practice: "General Transactions"
  jurisdictions: "General"
---
Run the skill.
`,
    );
  }
  const tabularKey = "commercial-agreement-tabular-review";
  const tabularRoot = `${archiveRoot}/tabular-review-workflows/${tabularKey}`;
  zip.file(
    `${tabularRoot}/SKILL.md`,
    `---
name: "${tabularKey}"
description: "Test skill"
license: "MIT"
metadata:
  version: "1.0.0"
  author: "Open Legal Products"
  language: "English"
  mike-display-name: "Commercial Agreement Review"
  mike-type: "tabular"
  practice: "General Transactions"
  jurisdictions: "General"
---
Run the skill.
`,
  );
  zip.file(
    `${tabularRoot}/table-columns.yaml`,
    `columns:
  - index: 0
    name: "Issue"
    prompt: "Identify the issue"
`,
  );
  return Buffer.from(await zip.generateAsync({ type: "nodebuffer" }));
}

describe("skill catalog synchronization", () => {
  it("uploads assets, sends no temporary paths to Postgres, and cleans up", async () => {
    storage.enabled = true;
    storage.uploadFile.mockClear();
    const bytes = await sourceArchive();
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const value =
        url instanceof Request ? url.url : url instanceof URL ? url.href : url;
      if (new URL(value).hostname === "api.github.com") {
        return new Response(JSON.stringify({ sha: COMMIT }), { status: 200 });
      }
      return new Response(bytes, { status: 200 });
    }) as typeof fetch;
    const rpc = vi.fn().mockResolvedValue({ data: null, error: null });
    const temporaryRoot = await mkdtemp(
      path.join(tmpdir(), "catalog-sync-test-"),
    );
    try {
      await expect(
        syncSkillCatalog({ rpc } as never, { temporaryRoot, fetchImpl }),
      ).resolves.toEqual({
        skills: 5,
        assets: 1,
        sourceCommit: COMMIT,
      });
      expect(storage.uploadFile).toHaveBeenCalledOnce();
      const [name, args] = rpc.mock.calls[0];
      expect(name).toBe("replace_mike_skills");
      expect(args.p_source_commit).toBe(COMMIT);
      expect(args.p_skills).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            skill_key: "proofread",
            assets: [
              expect.objectContaining({
                filename: "template.docx",
                storage_path: expect.stringContaining(
                  "mike-workflows/proofread/",
                ),
              }),
            ],
          }),
        ]),
      );
      expect(JSON.stringify(args)).not.toContain("temporary_path");
      await expect(readdir(temporaryRoot)).resolves.toEqual([]);
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });

  it.each([
    ["Supabase Storage", { status: 402, statusCode: "402" }],
    ["an S3-compatible store", { $metadata: { httpStatusCode: 402 } }],
  ])(
    "names a 402 from %s as the install's restricted storage and leaves the catalog alone",
    async (_store, fields) => {
      const refused = Object.assign(new Error("restricted"), fields);
      storage.enabled = true;
      storage.uploadFile.mockReset().mockRejectedValue(refused);
      const bytes = await sourceArchive();
      const fetchImpl = vi.fn(async (url: string | URL | Request) => {
        const value =
          url instanceof Request ? url.url : url instanceof URL ? url.href : url;
        if (new URL(value).hostname === "api.github.com") {
          return new Response(JSON.stringify({ sha: COMMIT }), { status: 200 });
        }
        return new Response(bytes, { status: 200 });
      }) as typeof fetch;
      const rpc = vi.fn();
      const temporaryRoot = await mkdtemp(
        path.join(tmpdir(), "catalog-sync-test-"),
      );
      try {
        const failure = await syncSkillCatalog({ rpc } as never, {
          temporaryRoot,
          fetchImpl,
        }).catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(SkillAssetStorageRestrictedError);
        expect((failure as Error).message).toContain("HTTP 402");
        expect((failure as Error).cause).toBe(refused);
        expect(rpc).not.toHaveBeenCalled();
        await expect(readdir(temporaryRoot)).resolves.toEqual([]);
      } finally {
        storage.uploadFile.mockReset().mockResolvedValue(undefined);
        await rm(temporaryRoot, { recursive: true, force: true });
      }
    },
  );

  it("names the upload step on any other storage failure and keeps its status", async () => {
    const refused = Object.assign(new Error("unavailable"), {
      status: 503,
      statusCode: "503",
    });
    storage.enabled = true;
    storage.uploadFile.mockReset().mockRejectedValue(refused);
    const bytes = await sourceArchive();
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const value =
        url instanceof Request ? url.url : url instanceof URL ? url.href : url;
      if (new URL(value).hostname === "api.github.com") {
        return new Response(JSON.stringify({ sha: COMMIT }), { status: 200 });
      }
      return new Response(bytes, { status: 200 });
    }) as typeof fetch;
    const temporaryRoot = await mkdtemp(
      path.join(tmpdir(), "catalog-sync-test-"),
    );
    try {
      const failure = await syncSkillCatalog({ rpc: vi.fn() } as never, {
        temporaryRoot,
        fetchImpl,
      }).catch((error: unknown) => error);
      expect(failure).not.toBeInstanceOf(SkillAssetStorageRestrictedError);
      expect((failure as Error).cause).toBe(refused);
      // What the Sentry event carries: the step and the store's status.
      expect(diagnosticErrorTags(failure)).toMatchObject({
        storage_operation: "upload",
        dependency_status: 503,
      });
    } finally {
      storage.uploadFile.mockReset().mockResolvedValue(undefined);
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });

  it("fails and cleans up instead of dropping assets without storage", async () => {
    storage.enabled = false;
    const bytes = await sourceArchive();
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const value =
        url instanceof Request ? url.url : url instanceof URL ? url.href : url;
      if (new URL(value).hostname === "api.github.com") {
        return new Response(JSON.stringify({ sha: COMMIT }), { status: 200 });
      }
      return new Response(bytes, { status: 200 });
    }) as typeof fetch;
    const rpc = vi.fn();
    const temporaryRoot = await mkdtemp(
      path.join(tmpdir(), "catalog-sync-test-"),
    );
    try {
      await expect(
        syncSkillCatalog({ rpc } as never, { temporaryRoot, fetchImpl }),
      ).rejects.toThrow("require configured S3-compatible storage");
      expect(rpc).not.toHaveBeenCalled();
      await expect(readdir(temporaryRoot)).resolves.toEqual([]);
    } finally {
      storage.enabled = true;
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });
});

/**
 * `mike_skills` holding `count` active rows and `inactive` retired ones;
 * the head count sees the retired rows unless filtered on `active`.
 */
function catalogDb(existing: {
  count: number | null;
  inactive?: number;
  error?: unknown;
}) {
  const select = vi.fn(() => {
    let activeOnly = false;
    const query = {
      eq(column: string, value: unknown) {
        if (column === "active" && value === true) activeOnly = true;
        return query;
      },
      then(
        resolve: (value: unknown) => unknown,
        reject: (reason: unknown) => unknown,
      ) {
        const count =
          existing.count === null
            ? null
            : existing.count + (activeOnly ? 0 : (existing.inactive ?? 0));
        return Promise.resolve({
          count,
          error: existing.error ?? null,
        }).then(resolve, reject);
      },
    };
    return query;
  });
  const from = vi.fn(() => ({ select }));
  const rpc = vi.fn().mockResolvedValue({ data: null, error: null });
  return { db: { from, rpc } as never, from, rpc };
}

let cutServer: Server | undefined;

/**
 * Real fetch against a local server that sends 200 headers, part of the
 * body, then drops the connection; GitHub's hosts are rewritten to it.
 */
async function interruptingGitHub(cut: "commit" | "archive") {
  cutServer = createServer((request, response) => {
    if (request.url?.startsWith("/api/") && cut !== "commit") {
      response.end(JSON.stringify({ sha: COMMIT }));
      return;
    }
    response.writeHead(200, {
      "content-type": cut === "commit" ? "application/json" : "application/zip",
    });
    response.write(cut === "commit" ? '{"sha":"bbbb' : "PK\u0003\u0004partial");
    setTimeout(() => response.socket?.destroy(), 10);
  });
  const server = cutServer;
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const requests: string[] = [];
  const fetchImpl = vi.fn((url: string | URL | Request, init?: RequestInit) => {
    const value = String(url)
      .replace("https://api.github.com/", `${origin}/api/`)
      .replace("https://codeload.github.com/", `${origin}/zip/`);
    requests.push(new URL(value).pathname.split("/")[1]);
    return fetch(value, init);
  }) as typeof fetch;
  return { fetchImpl, requests };
}

function refusingFetch(status: number, headers?: Record<string, string>) {
  return vi.fn(
    async () => new Response("refused", { status, headers }),
  ) as typeof fetch;
}

describe("skill catalog synchronization when GitHub refuses", () => {
  beforeEach(() => {
    vi.stubEnv("MIKE_SKILLS_GITHUB_TOKEN", "");
    vi.stubEnv("MIKE_SKILLS_REF", "main");
    // The settings' earlier names are still read when the new ones are unset.
    vi.stubEnv("MIKE_WORKFLOWS_GITHUB_TOKEN", undefined);
    vi.stubEnv("MIKE_WORKFLOWS_REF", undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    [401, undefined],
    [403, { "x-ratelimit-remaining": "0" }],
    [404, undefined],
    [503, undefined],
  ])(
    "keeps an existing catalog on %i",
    async (status, headers) => {
      const { db, from, rpc } = catalogDb({ count: 169 });
      const outcome = await syncSkillCatalogOrKeepExisting(db, {
        fetchImpl: refusingFetch(status, headers),
        retryDelaysMs: [],
      });
      expect(outcome).toMatchObject({
        outcome: "kept",
        skills: 169,
        error: { status },
      });
      expect(from).toHaveBeenCalledWith("mike_skills");
      expect(rpc).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["an empty catalog", { count: 0 }],
    ["an unreadable catalog", { count: null, error: { code: "42501" } }],
  ])("stays fatal with %s", async (_label, existing) => {
    const { db } = catalogDb(existing);
    await expect(
      syncSkillCatalogOrKeepExisting(db, {
        fetchImpl: refusingFetch(403, { "x-ratelimit-remaining": "0" }),
        retryDelaysMs: [],
      }),
    ).rejects.toMatchObject({ status: 403, rateLimited: true });
  });

  it("counts only active skills as a catalog to keep", async () => {
    const { db } = catalogDb({ count: 0, inactive: 7 });
    await expect(
      syncSkillCatalogOrKeepExisting(db, {
        fetchImpl: refusingFetch(403, { "x-ratelimit-remaining": "0" }),
        retryDelaysMs: [],
      }),
    ).rejects.toMatchObject({ status: 403 });
    const mixed = catalogDb({ count: 7, inactive: 3 });
    await expect(
      syncSkillCatalogOrKeepExisting(mixed.db, {
        fetchImpl: refusingFetch(403, { "x-ratelimit-remaining": "0" }),
        retryDelaysMs: [],
      }),
    ).resolves.toMatchObject({ outcome: "kept", skills: 7 });
  });

  it.each(["commit", "archive"] as const)(
    "keeps seven installed skills when the %s body is cut off, after retrying",
    async (cut) => {
      const { fetchImpl, requests } = await interruptingGitHub(cut);
      const temporaryRoot = await mkdtemp(
        path.join(tmpdir(), "catalog-sync-test-"),
      );
      try {
        const { db, rpc } = catalogDb({ count: 7 });
        const outcome = await syncSkillCatalogOrKeepExisting(db, {
          fetchImpl,
          temporaryRoot,
          retryDelaysMs: [0, 0],
        });
        expect(outcome).toMatchObject({ outcome: "kept", skills: 7 });
        if (outcome.outcome !== "kept") throw new Error("unreachable");
        expect(outcome.error).toBeInstanceOf(SkillSourceError);
        expect(outcome.error.status).toBeUndefined();
        expect(
          requests.filter((host) => host === (cut === "commit" ? "api" : "zip")),
        ).toHaveLength(3);
        expect(rpc).not.toHaveBeenCalled();
        expect(await readdir(temporaryRoot)).toEqual([]);
        const reported = new AppError(
          "skills.sync_failed",
          "Mike skill sync failed",
          { cause: outcome.error },
        );
        const tags = diagnosticErrorTags(reported);
        expect(tags).toMatchObject({
          error_kind: "skills.source_unavailable",
          failure_code: "UND_ERR_SOCKET",
        });
        expect(tags).not.toHaveProperty("dependency_status");
        expect(JSON.stringify(tags)).not.toMatch(/127\.0\.0\.1|github\.com/);
      } finally {
        await new Promise((resolve) => cutServer?.close(resolve));
        await rm(temporaryRoot, { recursive: true, force: true });
      }
    },
  );

  it("does not keep the catalog for failures that are not GitHub's", async () => {
    storage.enabled = false;
    const bytes = await sourceArchive();
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const value =
        url instanceof Request ? url.url : url instanceof URL ? url.href : url;
      if (new URL(value).hostname === "api.github.com") {
        return new Response(JSON.stringify({ sha: COMMIT }), { status: 200 });
      }
      return new Response(bytes, { status: 200 });
    }) as typeof fetch;
    const { db, from } = catalogDb({ count: 169 });
    const temporaryRoot = await mkdtemp(
      path.join(tmpdir(), "catalog-sync-test-"),
    );
    try {
      await expect(
        syncSkillCatalogOrKeepExisting(db, { temporaryRoot, fetchImpl }),
      ).rejects.toThrow("require configured S3-compatible storage");
      expect(from).not.toHaveBeenCalled();
    } finally {
      storage.enabled = true;
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });

  it("gives Sentry the status and the kind under the job's wrapper", async () => {
    const { db } = catalogDb({ count: 0 });
    const error = await syncSkillCatalogOrKeepExisting(db, {
      fetchImpl: refusingFetch(403, { "x-ratelimit-remaining": "0" }),
      retryDelaysMs: [],
    }).catch((caught: unknown) => caught);
    const reported = new AppError(
      "skills.sync_failed",
      "Mike skill sync failed",
      { cause: error },
    );
    expect(diagnosticErrorTags(reported)).toMatchObject({
      error_kind: "skills.source_rate_limited",
      dependency_status: 403,
    });
  });
});
