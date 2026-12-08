import assert from "node:assert/strict";
import { test } from "node:test";
import { fetchLatestEvent, renderEvent } from "./sentry-issue.mjs";

const event = {
  title: "Error: Failure in upload-worker / iteration / ECONNRESET",
  dateCreated: "2026-12-08T19:33:46Z",
  entries: [
    {
      type: "exception",
      data: {
        values: [
          {
            type: "Error",
            value: "Failure in upload-worker / iteration / ECONNRESET",
            stacktrace: {
              frames: [
                { filename: "node:internal/process/task_queues", function: "processTicksAndRejections", lineNo: 105, inApp: false },
                { filename: "src/lib/dbq/runner.ts", function: "claim", lineNo: 88, inApp: true },
                { filename: "src/modules/uploads/uploads.processing.ts", function: "tick", lineNo: 412, inApp: true },
              ],
            },
          },
        ],
      },
    },
    { type: "breadcrumbs", data: { values: [{ timestamp: "2026-12-08T19:33:45Z", category: "http", message: "", data: { method: "POST", status_code: 0 } }] } },
  ],
  tags: [
    { key: "environment", value: "self-hosted" },
    { key: "release", value: "mike@0.0.0" },
    { key: "user", value: "id:123" },
  ],
};

test("an event is reduced to the exception, our frames innermost first, the trail and the useful tags", () => {
  const text = renderEvent("MIKE-BACKEND-GE", event);
  assert.match(text, /Exception: `Error`: Failure in upload-worker/);
  assert.ok(text.indexOf("uploads.processing.ts:412") < text.indexOf("runner.ts:88"));
  assert.doesNotMatch(text, /task_queues/);
  assert.match(text, /http: {2}\{"method":"POST","status_code":0\}/);
  assert.match(text, /`environment=self-hosted`, `release=mike@0\.0\.0`/);
  assert.doesNotMatch(text, /id:123/);
});

test("the short id is resolved before the latest event is read", async () => {
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(url);
    return { ok: true, json: async () => (url.includes("/shortids/") ? { groupId: "42" } : event) };
  };
  const result = await fetchLatestEvent({ org: "acme", token: "t", shortId: "MIKE-BACKEND-GE", url: "https://sentry.example", fetchImpl });
  assert.equal(result.title, event.title);
  assert.deepEqual(seen, [
    "https://sentry.example/api/0/organizations/acme/shortids/MIKE-BACKEND-GE/",
    "https://sentry.example/api/0/organizations/acme/issues/42/events/latest/",
  ]);
  await assert.rejects(fetchLatestEvent({ org: "acme", token: "t", shortId: "X-1", fetchImpl: async () => ({ ok: false, status: 403 }) }), /event:read/);
});
