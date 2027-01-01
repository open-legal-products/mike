// Fail when the packaged app outgrows its size budget, and print what each
// part takes, so a dependency or packaging change that bloats the download
// is noticed when it lands.
//
// Usage: node scripts/check-app-size.mjs [path/to/the/unpacked/app]
// (default: what `npm run dist` leaves in dist/: MikeOSS.app on macOS,
// win-unpacked on Windows). Sizes are the files' own lengths in MiB, which is
// what gets downloaded. Disk usage (`du -sm`) is not used: for the same files
// it came out 253 or 267 MiB for the Electron framework and 251 or 262 for
// the services from one CI run to the next, which is more than the room the
// budget leaves, so the check failed changes that added nothing.
import fs from "node:fs";
import path from "node:path";

const desktop = path.join(import.meta.dirname, "..");
const built = process.platform === "win32"
  ? path.join(desktop, "dist", "win-unpacked")
  : path.join(desktop, "dist", process.arch === "arm64" ? "mac-arm64" : "mac", "MikeOSS.app");
const app = path.resolve(process.argv[2] ?? built);

// A Mac app keeps Electron in Contents/Frameworks and everything of Mike's in
// Contents/Resources; a Windows app has Electron's files beside resources/.
const mac = fs.existsSync(path.join(app, "Contents"));
const resources = mac ? path.join(app, "Contents", "Resources") : path.join(app, "resources");
if (!fs.existsSync(resources)) throw new Error(`No packaged app at ${app}; run npm run dist first`);

const MiB = 1024 * 1024;
// Budgets sit a little above the sizes measured on macOS when they were set,
// as disk usage (total 743, backend 85, frontend 152, shell 1); a file's
// length is at most a block less than the disk it takes, so they hold for
// lengths too. Raise one deliberately, with the reason, when the app has to
// grow. The backend, the frontend and the shell are the same files on both
// systems but for their native modules, so their budgets are shared; the
// whole Windows app has not been measured yet, so it has no budget of its
// own and its total is only printed.
const PARTS = [
  ...(mac ? [{ name: "Electron framework", dir: path.join(app, "Contents", "Frameworks") }] : []),
  { name: "Shell (app.asar)", dir: path.join(resources, "app.asar"), budget: 10 },
  { name: "Database (Postgres)", dir: path.join(resources, "local-stack", "bin") },
  { name: "Backend", dir: path.join(resources, "local-stack", "app", "backend"), budget: 100 },
  { name: "Frontend", dir: path.join(resources, "local-stack", "app", "frontend"), budget: 165 },
];
const TOTAL_BUDGET = mac ? 780 : undefined;

// A file is counted once, however it is reached. The identifiers are read as
// big integers: on Windows they do not fit a JavaScript number.
const counted = new Set();
function sizeOf(target) {
  const stat = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
  if (!stat) return 0;
  const id = `${stat.dev}:${stat.ino}`;
  if (counted.has(id)) return 0;
  counted.add(id);
  if (!stat.isDirectory()) return Number(stat.size);
  let bytes = 0;
  for (const entry of fs.readdirSync(target)) bytes += sizeOf(path.join(target, entry));
  return bytes;
}

const rows = PARTS.map((part) => ({ ...part, bytes: sizeOf(part.dir) }));
// The parts are counted already, so this walk adds only what lies outside them.
rows.push({ name: mac ? "Everything else" : "Electron and everything else", bytes: sizeOf(app) });
rows.push({ name: "Total", bytes: rows.reduce((sum, row) => sum + row.bytes, 0), budget: TOTAL_BUDGET });

const over = rows.filter((row) => row.budget !== undefined && row.bytes / MiB > row.budget);
console.log(`Size of ${path.relative(process.cwd(), app) || app}`);
for (const row of rows) {
  const budget = row.budget === undefined ? "" : ` (budget ${row.budget})`;
  console.log(`  ${row.name.padEnd(40)} ${(row.bytes / MiB).toFixed(0).padStart(5)} MiB${budget}${over.includes(row) ? "  OVER" : ""}`);
}
if (over.length > 0) {
  console.error(`Over budget: ${over.map((row) => row.name).join(", ")}. Find what grew, or raise the budget in scripts/check-app-size.mjs with the reason.`);
  process.exit(1);
}
