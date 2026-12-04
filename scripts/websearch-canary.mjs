#!/usr/bin/env node
// Runs three real DuckDuckGo searches through the backend's own search
// service (the desktop app's keyless web search), spaced as the app spaces
// them. Exits non-zero when DuckDuckGo blocks a search, a page cannot be read
// or a search finds nothing, so a change on DuckDuckGo's side is seen before
// users meet it. Prints only counts and failure kinds, never queries or
// results.
//
// Needs the backend built first: npm ci && npm run build in backend/.
//
//   node scripts/websearch-canary.mjs

import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const modulePath = join(root, "backend/dist/lib/webSearch/duckduckgo.js");

if (!existsSync(modulePath)) {
  console.error("websearch-canary: build the backend first (npm run build in backend/).");
  process.exit(2);
}

const { duckduckgo, DuckDuckGoSearchError, DUCK_DUCK_SCRAPE_VERSION } =
  createRequire(import.meta.url)(modulePath);

// General, public legal questions of the kind the app searches for.
const QUERIES = [
  "Companies Act 2006 section 172 duty to promote the success of the company",
  "GDPR Article 17 right to erasure",
  "Supreme Court of the United States opinions",
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let failed = false;
for (const [index, query] of QUERIES.entries()) {
  if (index > 0) await sleep(duckduckgo.requestSpacingMs);
  const label = `search ${index + 1}/${QUERIES.length}`;
  try {
    const results = await duckduckgo.search(query, null, { fetch });
    console.log(`${label}: ${results.length} results`);
    if (results.length === 0) failed = true;
  } catch (error) {
    const kind = error instanceof DuckDuckGoSearchError ? error.failure : "unexpected";
    console.log(`${label}: failed (${kind})`);
    failed = true;
  }
}

console.log(`duck-duck-scrape ${DUCK_DUCK_SCRAPE_VERSION}: ${failed ? "FAILED" : "ok"}`);
process.exit(failed ? 1 : 0);
