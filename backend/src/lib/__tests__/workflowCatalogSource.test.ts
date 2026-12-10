import { mkdtemp, readdir, readFile, rm } from "fs/promises";
import { tmpdir } from "os";
import path from "path";
import JSZip from "jszip";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  prepareWorkflowCatalog,
  resolveWorkflowSourceCommit,
  WorkflowSourceError,
  removePreparedWorkflowCatalog,
  validateWorkflowCatalogDocument,
} from "../workflowCatalogSource";

const COMMIT = "a".repeat(40);

// Anonymous unless a test passes a token, and resolved through the mocked
// commit lookup, whatever the machine running the suite has configured.
beforeEach(() => {
  vi.stubEnv("MIKE_WORKFLOWS_GITHUB_TOKEN", "");
  vi.stubEnv("MIKE_WORKFLOWS_REF", "main");
  vi.stubEnv("MIKE_WORKFLOWS_REPOSITORY", "Open-Legal-Products/mike-workflows");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

function skill(options: {
  key: string;
  title: string;
  type: "assistant" | "tabular";
}) {
  return `---
name: "${options.key}"
description: "Test workflow"
license: "MIT"
metadata:
  version: "1.0.0"
  author: "Open Legal Products"
  language: "English"
  mike-display-name: "${options.title}"
  mike-type: "${options.type}"
  mike-availability: "system"
  practice: "General Transactions"
  jurisdictions: "General"
---
Run the test workflow.
`;
}

async function archive(options: { duplicate?: boolean } = {}) {
  const zip = new JSZip();
  const root = "mike-workflows-test/";
  for (const [key, title] of [
    ["compare-documents", "Compare Documents"],
    ["extract-key-terms", "Extract Key Terms"],
    ["draft-from-template", "Draft From Template"],
  ] as const) {
    zip.file(
      `${root}assistant-workflows/${key}/SKILL.md`,
      skill({ key, title, type: "assistant" }),
    );
  }
  zip.file(
    `${root}assistant-workflows/proofread/SKILL.md`,
    skill({ key: "proofread", title: "Proofread", type: "assistant" }),
  );
  zip.file(
    `${root}assistant-workflows/proofread/assets/template.docx`,
    Buffer.from("test template"),
  );
  const requiredTabular = "commercial-agreement-tabular-review";
  zip.file(
    `${root}tabular-review-workflows/${requiredTabular}/SKILL.md`,
    skill({
      key: requiredTabular,
      title: "Commercial Agreement Review",
      type: "tabular",
    }),
  );
  zip.file(
    `${root}tabular-review-workflows/${requiredTabular}/table-columns.yaml`,
    `columns:
  - index: 0
    name: "Issue"
    prompt: "Identify the issue"
`,
  );
  zip.file(
    `${root}tabular-review-workflows/${options.duplicate ? "proofread" : "test-table"}/SKILL.md`,
    skill({
      key: options.duplicate ? "proofread" : "test-table",
      title: "Test Table",
      type: "tabular",
    }),
  );
  zip.file(
    `${root}tabular-review-workflows/${options.duplicate ? "proofread" : "test-table"}/table-columns.yaml`,
    `columns:
  - index: 0
    name: "Issue"
    prompt: "Identify the issue"
`,
  );
  return Buffer.from(await zip.generateAsync({ type: "nodebuffer" }));
}

function githubFetch(zipBytes: Buffer) {
  return vi.fn(async (url: string | URL | Request) => {
    const value =
      url instanceof Request ? url.url : url instanceof URL ? url.href : url;
    if (new URL(value).hostname === "api.github.com") {
      return new Response(JSON.stringify({ sha: COMMIT }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    // BodyInit wants an ArrayBuffer-backed view; Node's Buffer is typed over
    // ArrayBufferLike (it may sit on a SharedArrayBuffer), so hand Response a
    // plain Uint8Array over the same bytes.
    return new Response(new Uint8Array(zipBytes), {
      status: 200,
      headers: { "content-length": String(zipBytes.byteLength) },
    });
  }) as typeof fetch;
}

describe("GitHub workflow catalog preparation", () => {
  it("creates a validated temporary catalog and extracts assets", async () => {
    const temporaryRoot = await mkdtemp(
      path.join(tmpdir(), "catalog-source-test-"),
    );
    try {
      const prepared = await prepareWorkflowCatalog({
        temporaryRoot,
        fetchImpl: githubFetch(await archive()),
      });
      const document = validateWorkflowCatalogDocument(
        JSON.parse(await readFile(prepared.catalogPath, "utf8")) as unknown,
      );
      expect(document.source_commit).toBe(COMMIT);
      expect(document.workflows).toHaveLength(6);
      expect(
        document.workflows.find(
          (workflow) => workflow.workflow_key === "proofread",
        ),
      ).toMatchObject({
        distribution: "default",
        default_sort_order: 0,
        quick_action_name: "Proofread",
      });
      const asset = document.workflows.find(
        (workflow) => workflow.workflow_key === "proofread",
      )!.assets[0];
      expect(asset).toMatchObject({
        filename: "template.docx",
        file_type: "docx",
        size_bytes: 13,
      });
      await expect(readFile(asset.temporary_path, "utf8")).resolves.toBe(
        "test template",
      );

      await removePreparedWorkflowCatalog(prepared);
      await expect(readFile(prepared.catalogPath)).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });

  it("rejects duplicate workflow keys and cleans its temporary directory", async () => {
    const temporaryRoot = await mkdtemp(
      path.join(tmpdir(), "catalog-source-test-"),
    );
    try {
      await expect(
        prepareWorkflowCatalog({
          temporaryRoot,
          fetchImpl: githubFetch(await archive({ duplicate: true })),
        }),
      ).rejects.toThrow("duplicate key 'proofread'");
      await expect(readdir(temporaryRoot)).resolves.toEqual([]);
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });

  it("rejects oversized downloads before parsing and cleans up", async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const value =
        url instanceof Request ? url.url : url instanceof URL ? url.href : url;
      if (new URL(value).hostname === "api.github.com") {
        return new Response(JSON.stringify({ sha: COMMIT }), { status: 200 });
      }
      return new Response("oversized", {
        status: 200,
        headers: { "content-length": String(11 * 1024 * 1024) },
      });
    }) as typeof fetch;
    const temporaryRoot = await mkdtemp(
      path.join(tmpdir(), "catalog-source-test-"),
    );
    try {
      await expect(
        prepareWorkflowCatalog({ temporaryRoot, fetchImpl }),
      ).rejects.toThrow("10 MB compressed limit");
      await expect(readdir(temporaryRoot)).resolves.toEqual([]);
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });
});

function statusFetch(
  responses: Array<{ status: number; headers?: Record<string, string> }>,
) {
  let call = 0;
  return vi.fn(async () => {
    const next = responses[Math.min(call++, responses.length - 1)];
    return new Response(
      next.status === 200 ? JSON.stringify({ sha: COMMIT }) : "refused",
      { status: next.status, headers: next.headers },
    );
  }) as unknown as typeof fetch & { mock: { calls: unknown[][] } };
}

/** A body that delivers `head` and then fails the way a dropped socket does. */
function cutStream(head: Uint8Array, failure: Error) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(head));
    },
    pull(controller) {
      controller.error(failure);
    },
  });
}

describe("GitHub workflow source failures", () => {
  it.each([401, 403, 404])(
    "carries status %i without retrying and is not a rate limit",
    async (status) => {
      const fetchImpl = statusFetch([{ status }]);
      const error = await resolveWorkflowSourceCommit({
        fetchImpl,
        retryDelaysMs: [0, 0],
      }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(WorkflowSourceError);
      expect(error).toMatchObject({
        status,
        rateLimited: false,
        kind: "workflows.source_unavailable",
      });
      expect((error as Error).message).toContain(`GitHub returned ${status}`);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    },
  );

  it("names MIKE_WORKFLOWS_GITHUB_TOKEN when the anonymous limit is exhausted", async () => {
    const fetchImpl = statusFetch([
      { status: 403, headers: { "x-ratelimit-remaining": "0" } },
    ]);
    const error = await resolveWorkflowSourceCommit({
      fetchImpl,
      retryDelaysMs: [0, 0],
    }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      status: 403,
      rateLimited: true,
      kind: "workflows.source_rate_limited",
    });
    expect((error as Error).message).toContain(
      "set MIKE_WORKFLOWS_GITHUB_TOKEN",
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("records that a token was sent, never the token", async () => {
    const githubToken = "synthetic-token-value";
    const error = await resolveWorkflowSourceCommit({
      githubToken,
      fetchImpl: statusFetch([{ status: 401 }]),
    }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ status: 401, authenticated: true });
    expect(JSON.stringify(error)).not.toContain(githubToken);
    expect((error as Error).message).not.toContain(githubToken);
    const anonymous = await resolveWorkflowSourceCommit({
      githubToken: "",
      fetchImpl: statusFetch([{ status: 401 }]),
    }).catch((caught: unknown) => caught);
    expect(anonymous).toMatchObject({ authenticated: false });
  });

  it.each([429, 500, 502, 503])(
    "retries %i and succeeds when GitHub recovers",
    async (status) => {
      const fetchImpl = statusFetch([{ status }, { status }, { status: 200 }]);
      await expect(
        resolveWorkflowSourceCommit({ fetchImpl, retryDelaysMs: [0, 0] }),
      ).resolves.toMatchObject({ commit: COMMIT });
      expect(fetchImpl).toHaveBeenCalledTimes(3);
    },
  );

  it.each([
    [429, true],
    [503, false],
  ])("gives up on %i after the retries", async (status, rateLimited) => {
    const fetchImpl = statusFetch([{ status }]);
    await expect(
      resolveWorkflowSourceCommit({ fetchImpl, retryDelaysMs: [0, 0] }),
    ).rejects.toMatchObject({ status, rateLimited });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("does not wait out a long Retry-After", async () => {
    const fetchImpl = statusFetch([
      { status: 429, headers: { "retry-after": "3600" } },
    ]);
    await expect(
      resolveWorkflowSourceCommit({ fetchImpl, retryDelaysMs: [0, 0] }),
    ).rejects.toMatchObject({ status: 429, rateLimited: true });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("sends MIKE_WORKFLOWS_GITHUB_TOKEN with the archive download too", async () => {
    vi.stubEnv("MIKE_WORKFLOWS_GITHUB_TOKEN", "synthetic-token-value");
    const fetchImpl = vi.fn(
      async (_url: string | URL | Request, _init?: RequestInit) =>
        new Response("refused", {
          status: 403,
          headers: { "x-ratelimit-remaining": "0" },
        }),
    );
    fetchImpl.mockResolvedValueOnce(
      new Response(JSON.stringify({ sha: COMMIT }), { status: 200 }),
    );
    const temporaryRoot = await mkdtemp(
      path.join(tmpdir(), "catalog-source-test-"),
    );
    try {
      const error = await prepareWorkflowCatalog({
        temporaryRoot,
        fetchImpl: fetchImpl as typeof fetch,
        retryDelaysMs: [],
      }).catch((caught: unknown) => caught);
      expect(error).toMatchObject({ status: 403, authenticated: true });
      expect((error as Error).message).not.toContain("set MIKE_WORKFLOWS_GITHUB_TOKEN");
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      for (const [, init] of fetchImpl.mock.calls) {
        expect(init?.headers).toMatchObject({
          Authorization: "Bearer synthetic-token-value",
        });
      }
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });

  it("wraps a network failure and keeps it as the cause", async () => {
    const cause = Object.assign(new TypeError("fetch failed"), {
      code: "ECONNRESET",
    });
    const fetchImpl = vi.fn().mockRejectedValue(cause) as typeof fetch;
    const error = await resolveWorkflowSourceCommit({ fetchImpl }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(WorkflowSourceError);
    expect(error).toMatchObject({ rateLimited: false, cause });
    expect((error as WorkflowSourceError).status).toBeUndefined();
  });

  it("retries a commit response cut off after its headers", async () => {
    const terminated = new TypeError("terminated", {
      cause: Object.assign(new Error("other side closed"), {
        code: "UND_ERR_SOCKET",
      }),
    });
    let call = 0;
    const fetchImpl = vi.fn(async () =>
      call++ === 0
        ? new Response(cutStream(Buffer.from('{"sha":"aa'), terminated), {
            status: 200,
          })
        : new Response(JSON.stringify({ sha: COMMIT }), { status: 200 }),
    ) as typeof fetch;
    await expect(
      resolveWorkflowSourceCommit({ fetchImpl, retryDelaysMs: [0, 0] }),
    ).resolves.toMatchObject({ commit: COMMIT });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("treats a commit body that is not JSON as cut off", async () => {
    const fetchImpl = vi.fn(
      async () => new Response('{"sha":"aa', { status: 200 }),
    ) as typeof fetch;
    const error = await resolveWorkflowSourceCommit({
      fetchImpl,
      retryDelaysMs: [0, 0],
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(WorkflowSourceError);
    expect(error).toMatchObject({ kind: "workflows.source_unavailable" });
    expect((error as Error).message).toContain("response was cut off");
    expect((error as WorkflowSourceError).status).toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("restarts an archive download cut off mid-body", async () => {
    const bytes = await archive();
    let downloads = 0;
    const complete = githubFetch(bytes);
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      if (String(url).startsWith("https://codeload.github.com/") && downloads++ === 0) {
        return new Response(
          cutStream(bytes.subarray(0, 64), new TypeError("terminated")),
          { status: 200 },
        );
      }
      return complete(url);
    }) as typeof fetch;
    const temporaryRoot = await mkdtemp(
      path.join(tmpdir(), "catalog-source-test-"),
    );
    try {
      const prepared = await prepareWorkflowCatalog({
        temporaryRoot,
        fetchImpl,
        retryDelaysMs: [0, 0],
      });
      expect(prepared.sourceCommit).toBe(COMMIT);
      expect(downloads).toBe(2);
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });

  it.each([
    ["is cut off on every attempt", "cut"],
    ["ends short of its declared length", "short"],
  ] as const)(
    "reports the source unavailable when the archive %s",
    async (_label, mode) => {
      const bytes = await archive();
      const fetchImpl = vi.fn(async (url: string | URL | Request) => {
        if (String(url).startsWith("https://api.github.com/")) {
          return new Response(JSON.stringify({ sha: COMMIT }), { status: 200 });
        }
        return mode === "cut"
          ? new Response(
              cutStream(bytes.subarray(0, 64), new TypeError("terminated")),
              { status: 200 },
            )
          : new Response(new Uint8Array(bytes.subarray(0, 64)), {
              status: 200,
              headers: { "content-length": String(bytes.byteLength) },
            });
      }) as typeof fetch;
      const temporaryRoot = await mkdtemp(
        path.join(tmpdir(), "catalog-source-test-"),
      );
      try {
        const error = await prepareWorkflowCatalog({
          temporaryRoot,
          fetchImpl,
          retryDelaysMs: [0, 0],
        }).catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(WorkflowSourceError);
        expect(error).toMatchObject({ kind: "workflows.source_unavailable" });
        expect(fetchImpl).toHaveBeenCalledTimes(4);
        await expect(readdir(temporaryRoot)).resolves.toEqual([]);
      } finally {
        await rm(temporaryRoot, { recursive: true, force: true });
      }
    },
  );

  it("keeps a complete but malformed archive a content failure", async () => {
    const garbage = Buffer.from("this is not a zip archive");
    const temporaryRoot = await mkdtemp(
      path.join(tmpdir(), "catalog-source-test-"),
    );
    try {
      const fetchImpl = githubFetch(garbage);
      const error = await prepareWorkflowCatalog({
        temporaryRoot,
        fetchImpl,
        retryDelaysMs: [0, 0],
      }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(WorkflowSourceError);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });

  it("carries the status of a refused archive download and cleans up", async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const value =
        url instanceof Request ? url.url : url instanceof URL ? url.href : url;
      if (new URL(value).hostname === "api.github.com") {
        return new Response(JSON.stringify({ sha: COMMIT }), { status: 200 });
      }
      return new Response("missing", { status: 404 });
    }) as typeof fetch;
    const temporaryRoot = await mkdtemp(
      path.join(tmpdir(), "catalog-source-test-"),
    );
    try {
      await expect(
        prepareWorkflowCatalog({ temporaryRoot, fetchImpl }),
      ).rejects.toMatchObject({
        status: 404,
        kind: "workflows.source_unavailable",
      });
      await expect(readdir(temporaryRoot)).resolves.toEqual([]);
    } finally {
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });
});
