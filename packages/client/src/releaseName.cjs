// The release string every Mike runtime tags its Sentry events with, and the
// one the build plugins upload source maps under. Kept as plain CommonJS so
// next.config.ts, word-addin/webpack.config.js and the backend build can
// require it at build time; `releaseName` in ./sentryEvent.ts and in
// backend/src/lib/observability/sentry.ts are the TypeScript twins for
// runtime code, and sentryEvent.test.ts checks they agree.
//
//   mike@<version>+<sha12>   CI build: VERSION (or VERSION-dev.<run>) + commit
//   mike@<version>           build with no commit to read (Docker, tarball)
//   mike@0.0.0               no version could be found at all
//
// Sentry parses `package@version+build` as semver, so releases order by
// version (an old self-hosted install reporting late sorts where it belongs)
// while the build metadata keeps the exact commit. 0.0.0 marks a build whose
// version is unknown.
//
// Run as a script, it writes the build identity as JSON to the path given
// (the backend build stamps dist/build-identity.json this way).

const fs = require("node:fs");
const path = require("node:path");

const UNVERSIONED = "0.0.0";
// Semver core, optional prerelease, no build metadata (the sha is the build).
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
// An abbreviated or full commit hash; anything else is not a commit.
const COMMIT_PATTERN = /^[0-9a-f]{7,40}$/i;
// The repository root: this file is packages/client/src/releaseName.cjs, in
// a checkout and in every Docker image that copies it.
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");
// Commits that build platforms expose to the build, after GIT_SHA.
const PLATFORM_COMMIT_VARIABLES = [
  "VERCEL_GIT_COMMIT_SHA",
  "CF_PAGES_COMMIT_SHA",
  "WORKERS_CI_COMMIT_SHA",
  "RENDER_GIT_COMMIT",
  "RAILWAY_GIT_COMMIT_SHA",
  "GITHUB_SHA",
  "SOURCE_COMMIT",
];

function normalizeVersion(raw) {
  const trimmed = (raw ?? "").trim().replace(/^v/, "");
  return VERSION_PATTERN.test(trimmed) ? trimmed : UNVERSIONED;
}

function normalizeCommit(raw) {
  const trimmed = (raw ?? "").trim();
  return COMMIT_PATTERN.test(trimmed) ? trimmed.toLowerCase() : "";
}

/** The first candidate that is a real version, or "". */
function firstVersion(...candidates) {
  for (const candidate of candidates) {
    const version = normalizeVersion(candidate);
    if (version !== UNVERSIONED) return version;
  }
  return "";
}

/** The first candidate that is a commit hash, or "". */
function firstCommit(...candidates) {
  for (const candidate of candidates) {
    const commit = normalizeCommit(candidate);
    if (commit) return commit;
  }
  return "";
}

function releaseName(explicit, version, gitSha) {
  const named = (explicit ?? "").trim();
  if (named) return named;
  const sha = normalizeCommit(gitSha).slice(0, 12);
  const base = `mike@${normalizeVersion(version)}`;
  return sha ? `${base}+${sha}` : base;
}

function readText(file) {
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
}

/**
 * The commit checked out at `root`, read from .git without running git.
 * Handles a worktree's `.git` file and refs packed into packed-refs; "" when
 * `root` is not the top of a checkout.
 */
function readGitHead(root) {
  let gitDir = path.join(root, ".git");
  try {
    if (fs.statSync(gitDir).isFile()) {
      const pointer = /^gitdir:\s*(.+)$/m.exec(readText(gitDir));
      if (!pointer) return "";
      gitDir = path.resolve(root, pointer[1].trim());
    }
  } catch {
    return "";
  }
  const head = readText(path.join(gitDir, "HEAD"));
  if (!head.startsWith("ref:")) return normalizeCommit(head);
  const ref = head.slice(4).trim();
  const commonDir = readText(path.join(gitDir, "commondir"));
  const dirs = commonDir ? [gitDir, path.resolve(gitDir, commonDir)] : [gitDir];
  for (const dir of dirs) {
    const loose = normalizeCommit(readText(path.join(dir, ref)));
    if (loose) return loose;
    for (const line of readText(path.join(dir, "packed-refs")).split("\n")) {
      const [sha, name] = line.trim().split(/\s+/);
      if (name === ref) return normalizeCommit(sha);
    }
  }
  return "";
}

/**
 * The version and commit a build is stamped with. The version is MIKE_VERSION
 * when it is a version, else the checked-in VERSION file. The commit is
 * GIT_SHA when it is a commit hash, else the build platform's commit
 * variable, else the HEAD of the checkout at `root`. Either is "" when
 * nothing is available.
 */
function resolveBuildIdentity(env = process.env, root = REPO_ROOT) {
  return {
    version: firstVersion(env.MIKE_VERSION, readText(path.join(root, "VERSION"))),
    gitSha: firstCommit(
      env.GIT_SHA,
      ...PLATFORM_COMMIT_VARIABLES.map((name) => env[name]),
    ) || readGitHead(root),
  };
}

module.exports = {
  UNVERSIONED,
  PLATFORM_COMMIT_VARIABLES,
  normalizeVersion,
  normalizeCommit,
  firstVersion,
  firstCommit,
  releaseName,
  readGitHead,
  resolveBuildIdentity,
};

if (require.main === module) {
  const target = process.argv[2];
  if (!target) {
    console.error("usage: node releaseName.cjs <output.json>");
    process.exit(2);
  }
  const identity = resolveBuildIdentity();
  fs.mkdirSync(path.dirname(path.resolve(target)), { recursive: true });
  fs.writeFileSync(target, `${JSON.stringify(identity)}\n`);
  console.log(`build identity: ${releaseName(undefined, identity.version, identity.gitSha)}`);
}
