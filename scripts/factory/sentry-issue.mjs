#!/usr/bin/env node
// Prints what an investigator needs from one Sentry issue: the exception, the
// frames in our code, the trail of events before it, and its tags. Fetched
// once by a script so the agent never holds the Sentry token and does not
// spend its budget paging through an API.
//
//   SENTRY_AUTH_TOKEN=... SENTRY_ORG=... node scripts/factory/sentry-issue.mjs MIKE-BACKEND-GE
//
// The token needs org:read and event:read. See docs/factory.md.

import { pathToFileURL } from "node:url";

const KEEP_TAGS = ["environment", "release", "level", "handled", "mechanism", "runtime", "browser", "os", "transaction", "url", "server_name"];

export function renderEvent(shortId, event) {
  const lines = [`#### ${shortId}`, "", `Latest event ${event.dateCreated ?? "unknown"}: ${event.title ?? ""}`];
  const entry = (type) => (event.entries ?? []).find((item) => item.type === type)?.data;

  for (const value of entry("exception")?.values ?? []) {
    lines.push("", `Exception: \`${value.type ?? "Error"}\`: ${value.value ?? ""}`);
    const frames = (value.stacktrace?.frames ?? []).filter((frame) => frame.inApp).slice(-12).reverse();
    if (frames.length > 0) {
      lines.push("", "Frames in our code, innermost first:", "");
      for (const frame of frames) {
        lines.push(`- \`${frame.filename ?? frame.module ?? "?"}:${frame.lineNo ?? "?"}\` in \`${frame.function ?? "?"}\``);
      }
    }
  }

  const crumbs = (entry("breadcrumbs")?.values ?? []).slice(-20);
  if (crumbs.length > 0) {
    lines.push("", "Before it:", "");
    for (const crumb of crumbs) {
      const data = crumb.data ? ` ${JSON.stringify(crumb.data).slice(0, 200)}` : "";
      lines.push(`- ${crumb.timestamp ?? ""} ${crumb.category ?? crumb.type ?? ""}: ${(crumb.message ?? "").slice(0, 200)}${data}`);
    }
  }

  const tags = (event.tags ?? []).filter((tag) => KEEP_TAGS.includes(tag.key) || tag.key.startsWith("mike."));
  if (tags.length > 0) {
    lines.push("", "Tags: " + tags.map((tag) => `\`${tag.key}=${tag.value}\``).join(", "));
  }
  return lines.join("\n");
}

export async function fetchLatestEvent({ org, token, shortId, url = "https://sentry.io", fetchImpl = fetch }) {
  const get = async (path) => {
    const response = await fetchImpl(`${url}/api/0/organizations/${org}/${path}`, { headers: { Authorization: `Bearer ${token}` } });
    if (!response.ok) {
      throw new Error(`Sentry answered ${response.status} for ${path}. The token needs the org:read and event:read scopes.`);
    }
    return response.json();
  };
  const { groupId } = await get(`shortids/${encodeURIComponent(shortId)}/`);
  return get(`issues/${groupId}/events/latest/`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const token = process.env.SENTRY_AUTH_TOKEN;
  const org = process.env.SENTRY_ORG;
  const shortIds = process.argv.slice(2);
  if (!token || !org || shortIds.length === 0) {
    console.error("Usage: SENTRY_AUTH_TOKEN=... SENTRY_ORG=... node scripts/factory/sentry-issue.mjs <ISSUE-ID>...");
    process.exit(2);
  }
  for (const shortId of shortIds) {
    try {
      console.log(renderEvent(shortId, await fetchLatestEvent({ org, token, shortId, url: process.env.SENTRY_URL || undefined })));
    } catch (error) {
      // One unreadable issue should not cost the investigator the others.
      console.log(`#### ${shortId}\n\nCould not be read: ${error.message}`);
    }
    console.log("");
  }
}
