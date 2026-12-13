// Checks and notices for the desktop's esbuild bundle (bundle-backend.mjs).
import fs from "node:fs/promises";
import path from "node:path";

export const LICENSE_FILE = /^(licen[cs]e|copying|notice|authors|third[-_]party)/i;

export const isAiSdk = (name) => name === "ai" || name.startsWith("@ai-sdk/") || name === "@openrouter/ai-sdk-provider";

// Next's standalone trace includes build metadata and development files.
// Keep product assets, code, and package notices, including Markdown licenses.
export function stageFrontendFile(relative) {
  const parts = relative.split(/[\\/]/);
  const name = parts.at(-1);
  if (/^\.env(?:\.|$)/i.test(name) || name.endsWith(".nft.json")) return false;
  return !parts.includes("node_modules") || LICENSE_FILE.test(name) || !/\.(map|d\.[cm]?ts|md)$/i.test(name);
}

/** The installed package directory and name an esbuild metafile input belongs to. */
function packageOf(input) {
  const match = input.replaceAll("\\", "/").match(/^(.*node_modules\/((?:@[^/]+\/)?[^/]+))\//);
  return match ? { dir: match[1], name: match[2] } : null;
}

/** Fails when any bundled module comes from the AI SDK. */
export function assertNoAiSdk(inputs) {
  const bundled = inputs.filter((input) => isAiSdk(packageOf(input)?.name ?? ""));
  if (bundled.length > 0) throw new Error(`The AI SDK was bundled:\n${bundled.join("\n")}`);
}

/**
 * Fails when a bundled module other than `allowed` mentions `marker` (its
 * own URL). Bundled, a module's location is the bundle's, so anything it
 * resolves relative to itself is looked for beside the bundle.
 */
export function assertModuleUrlUse(file, source, marker, allowed, skip = () => false) {
  let module = "";
  const offenders = new Set();
  for (const line of source.split(/\r?\n/)) {
    if (/^\/\/ \S/.test(line)) module = line.slice(3).replaceAll("\\", "/");
    else if (line.includes(marker) && !skip(line) && !allowed.has(module)) offenders.add(module || line);
  }
  if (offenders.size > 0) {
    throw new Error(`${file}: these modules resolve paths from their own location, which bundling breaks:\n${[...offenders].join("\n")}`);
  }
}

/** The license files of every package bundled from `root`, for a notices file. */
export async function thirdPartyNotices(root, inputs, heading) {
  const packages = new Map();
  for (const input of inputs) {
    const found = packageOf(input);
    if (found) packages.set(found.dir, found.name);
  }
  const notices = heading;
  for (const [relative, name] of [...packages].sort((a, b) => a[1].localeCompare(b[1]) || a[0].localeCompare(b[0]))) {
    const dir = path.join(root, relative);
    const manifest = JSON.parse(await fs.readFile(path.join(dir, "package.json"), "utf8"));
    const license = typeof manifest.license === "string" ? manifest.license : JSON.stringify(manifest.license ?? manifest.licenses ?? "UNKNOWN");
    notices.push("", "=".repeat(78), `${name}@${manifest.version} (${license})`, "=".repeat(78));
    const files = (await fs.readdir(dir, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && LICENSE_FILE.test(entry.name))
      .map((entry) => entry.name)
      .sort();
    if (files.length === 0) notices.push("", "(the package ships no license file; its package.json declares the license above)");
    for (const file of files) notices.push("", `--- ${file}`, "", (await fs.readFile(path.join(dir, file), "utf8")).trimEnd());
  }
  return { text: notices.join("\n") + "\n", packages: packages.size };
}
