import { afterEach, describe, expect, it } from "vitest";
import { runWithRequestContext } from "../requestContext";
import { createBrokerClient, StorageBrokerError } from "./broker";
import {
  downloadFile,
  headFile,
  listFiles,
  setStorageBrokerClient,
  storageBackendKind,
  storageFailureClass,
  StorageOperationError,
  uploadFile,
} from "../storage";

function recordingFetch(answer: () => Response) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return answer();
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

describe("broker storage adapter", () => {
  afterEach(() => setStorageBrokerClient(null));

  it("refuses every operation with no signed-in user in context, before sending anything", async () => {
    const { calls, fetchImpl } = recordingFetch(() => new Response("x"));
    const client = createBrokerClient({ baseUrl: "http://broker", fetch: fetchImpl });
    setStorageBrokerClient(client);
    expect(storageBackendKind()).toBe("broker");

    const operations: Array<() => Promise<unknown>> = [
      () => client.adapter.downloadFile("documents/a/b/source.pdf"),
      () => client.adapter.uploadFile("documents/a/b/source.pdf", new ArrayBuffer(1), "text/plain"),
      () => client.adapter.headFile("documents/a/b/source.pdf"),
      () => client.adapter.listFiles("documents/a/"),
      () => client.adapter.copyFile("a/b", "a/c"),
      () => client.adapter.deleteFile("a/b"),
      () => client.adapter.getSignedUrl("a/b", 60),
      () => client.adapter.getSignedUploadUrl("a/b", "text/plain", 1, 60),
      () => client.adapter.openReadStream("a/b"),
      () => client.signDownloadLink("a/b", "b.pdf"),
      () => client.redeemDownloadLink("token"),
    ];
    for (const operation of operations) {
      await expect(operation()).rejects.toMatchObject({ code: "Unauthenticated", status: 401 });
    }
    expect(calls).toEqual([]);

    // Through the facade the refusal keeps the facade's error classes.
    const failure = await downloadFile("documents/a/b/source.pdf").catch((error) => error);
    expect(failure).toBeInstanceOf(StorageOperationError);
    expect(storageFailureClass(failure)).toBe("access_denied");
    await expect(uploadFile("a/b", new ArrayBuffer(1), "text/plain")).rejects.toBeInstanceOf(StorageBrokerError);
    await expect(listFiles("a/")).rejects.toBeInstanceOf(StorageBrokerError);
    expect(calls).toEqual([]);
  });

  it("presents the request's own token and maps the broker's answers onto the facade's", async () => {
    let answer = () => json(403, { code: "AccessDenied" });
    const { calls, fetchImpl } = recordingFetch(() => answer());
    setStorageBrokerClient(createBrokerClient({ baseUrl: "http://broker/", fetch: fetchImpl }));

    const denied = await runWithRequestContext({ accessToken: "user-token" }, () =>
      downloadFile("documents/a/b/source.pdf").catch((error) => error),
    );
    expect(storageFailureClass(denied)).toBe("access_denied");
    expect(calls[0].url).toBe("http://broker/v1/object?key=documents%2Fa%2Fb%2Fsource.pdf");
    expect(new Headers(calls[0].init.headers).get("authorization")).toBe("Bearer user-token");

    answer = () => json(404, { code: "NoSuchKey" });
    expect(await runWithRequestContext({ accessToken: "t" }, () => downloadFile("a/b"))).toBeNull();
    answer = () => new Response(null, { status: 404 });
    expect(await runWithRequestContext({ accessToken: "t" }, () => headFile("a/b"))).toBeNull();

    answer = () => json(502, { code: "NoSuchBucket", detail: "secret details are ignored" });
    const store = await runWithRequestContext({ accessToken: "t" }, () =>
      downloadFile("a/b").catch((error) => error),
    );
    expect(storageFailureClass(store)).toBe("bucket_not_found");
    expect(String((store as Error).cause)).not.toContain("secret");

    answer = () => json(502, { code: "not a fixed code!" });
    const odd = await runWithRequestContext({ accessToken: "t" }, () =>
      downloadFile("a/b").catch((error) => error),
    );
    expect((odd as { cause: StorageBrokerError }).cause.code).toBe("StoreFailed");
  });

  it("keeps the context across awaits and separate between concurrent requests", async () => {
    const { calls, fetchImpl } = recordingFetch(() => json(200, { keys: [] }));
    setStorageBrokerClient(createBrokerClient({ baseUrl: "http://broker", fetch: fetchImpl }));
    await Promise.all(
      ["one", "two", "three"].map((token) =>
        runWithRequestContext({ accessToken: token }, async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          await listFiles("documents/x/");
        }),
      ),
    );
    expect(calls.map((call) => new Headers(call.init.headers).get("authorization")).sort()).toEqual([
      "Bearer one",
      "Bearer three",
      "Bearer two",
    ]);
  });
});
