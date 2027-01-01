// The desktop counterpart of .github/workflows/schema-drift.yml, run through
// the app's OWN migration runner instead of psql.
//
// Why this exists: main's drift job proves "baseline schema.sql + migrations
// added since == today's schema.sql" for deployments upgraded with psql. The
// desktop app upgrades a person's workspace with schema.js instead (pure-JS
// `pg`, no psql in the bundle), so that guarantee says nothing about it — and
// a migration psql applies happily (CREATE INDEX CONCURRENTLY) would take
// every existing installation down at boot while a first-run e2e stayed
// green, because a fresh install never replays migrations at all.
//
// So: start the bundled Postgres in a temp dir, build the "existing
// installation" (baseline schema.sql out of git, which records the ledger an
// install of that vintage carries), upgrade it with schema.applySchema, and demand
// the result fingerprints identically to a fresh install through the same
// code. Needs the fetched pg binaries (`npm run local:fetch`, or
// MIKE_LOCAL_FETCH_ONLY=postgres for just these) and git history reaching
// BASELINE_REF (CI checks out with fetch-depth: 0).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const net = require("node:net");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { Client } = require("pg");
const schema = require("./schema");
const { startPostgres, stopPostgresAndWait } = require("./postgres");
const { TRANSACTION_BLOCK_ERROR } = require("./sql");

// The first schema a desktop install can have been made from: the app's
// database keeps people in the backend's own sign-in tables, which the older
// migrations (written against GoTrue's) cannot be replayed on, and no build
// before this one was released. Advance it only to a commit at which
// schema.sql and the migrations agree; never move it back.
const BASELINE_REF = "d2d71a91a933dbe275c47f9ba818ff05c1671279";

const REPO = path.resolve(__dirname, "..", "..", "..");
const BACKEND = path.join(REPO, "backend");
const PG_BIN = path.join(__dirname, "..", "..", "local-stack", "bin", "pg", "bin");
const pgProgram = (name) => path.join(PG_BIN, process.platform === "win32" ? `${name}.exe` : name);
const FINGERPRINT_SQL = path.join(BACKEND, "scripts", "schema-fingerprint.sql");

const pgAvailable = fs.existsSync(pgProgram("postgres"));
const gitHasBaseline =
  spawnSync("git", ["-C", REPO, "cat-file", "-e", `${BASELINE_REF}^{commit}`]).status === 0;
const required = process.env.MIKE_REQUIRE_LOCAL_STACK === "1";
if (required) {
  assert.ok(pgAvailable, `MIKE_REQUIRE_LOCAL_STACK=1 but no postgres at ${PG_BIN} — run local:fetch`);
  assert.ok(gitHasBaseline, `MIKE_REQUIRE_LOCAL_STACK=1 but git cannot see ${BASELINE_REF} — shallow clone?`);
}
const skip = !pgAvailable
  ? `bundled postgres not fetched (${PG_BIN})`
  : !gitHasBaseline
    ? `baseline ${BASELINE_REF} not in git history`
    : false;

const git = (...args) => {
  const res = spawnSync("git", ["-C", REPO, ...args], { encoding: "utf8", maxBuffer: 64 << 20 });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
  return res.stdout;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

// A throwaway cluster from the same binaries the app bundles. Trust auth on
// loopback: this is a test database that lives for a few seconds.
async function startCluster() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mike-upgrade-test-"));
  const pgdata = path.join(dir, "pgdata");
  const res = spawnSync(pgProgram("initdb"),
    ["-D", pgdata, "-U", "postgres", "-E", "UTF8", "--auth=trust"], { encoding: "utf8" });
  if (res.status !== 0) throw new Error(`initdb failed: ${res.stderr}`);
  const port = await freePort();
  // Started as the app starts it (./postgres.js): through pg_ctl, which is
  // what lets it run on a Windows build machine.
  const proc = startPostgres({
    pgCtl: pgProgram("pg_ctl"),
    pgdata,
    port,
    logFile: path.join(dir, "postgres.log"),
    env: process.env,
    settings: { fsync: "off" },
  });
  const serverLog = () => {
    try { return fs.readFileSync(path.join(dir, "postgres.log"), "utf8").slice(-2000); } catch { return ""; }
  };
  const withPg = async (fn) => {
    const client = new Client({ host: "127.0.0.1", port, user: "postgres", database: "postgres" });
    await client.connect();
    try { return await fn(client); } finally { await client.end(); }
  };
  const deadline = Date.now() + 30_000;
  for (;;) {
    if (proc.exitCode !== null) throw new Error(`postgres exited: ${serverLog()}`);
    try { await withPg((c) => c.query("select 1")); break; } catch { /* booting */ }
    if (Date.now() > deadline) throw new Error(`postgres never came up: ${serverLog()}`);
    await sleep(200);
  }
  const stop = async () => {
    // Windows has no signal for a clean stop; pg_ctl asks for one everywhere.
    stopPostgresAndWait({ pgCtl: pgProgram("pg_ctl"), pgdata, env: process.env, seconds: 10 });
    if (proc.exitCode === null) proc.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { withPg, stop, port };
}

// The roles and the sign-in's tables are made the way the app makes them at
// every start (schema.prepareRoles); only the product schema is under test.
const PASSWORDS = { app: "test-app", auth: "test-auth", accounts: "test-accounts" };
async function resetDatabase(withPg) {
  await schema.pgExec(withPg, `
    drop schema if exists public cascade;
    create schema public authorization pg_database_owner;
    grant usage on schema public to public;
    drop schema if exists auth cascade;
  `, "reset");
  await schema.prepareRoles(withPg, BACKEND, PASSWORDS);
}

// backend/scripts/schema-fingerprint.sql is written for `psql -XAtq`: the
// `\echo` section labels are the only psql-isms, so drop them and run the
// remaining selects as one batch; every query carries a total ORDER BY.
async function fingerprint(withPg) {
  const sql = fs.readFileSync(FINGERPRINT_SQL, "utf8")
    .split("\n").filter((line) => !line.startsWith("\\")).join("\n");
  const results = await withPg((c) => c.query(sql));
  return (Array.isArray(results) ? results : [results])
    .flatMap((r) => r.rows.map((row) => Object.values(row).join("|")))
    .join("\n");
}

const baselineSchema = () => git("show", `${BASELINE_REF}:backend/schema.sql`);
const baselineMigrations = () =>
  git("ls-tree", "--name-only", BASELINE_REF, "backend/migrations/")
    .split("\n").filter((f) => f.endsWith(".sql")).map((f) => path.basename(f)).sort();

// What an installation created at BASELINE_REF looks like on disk: that
// commit's schema.sql, which records every migration shipped at that time as
// already contained in it.
async function buildBaselineInstallation(withPg) {
  await resetDatabase(withPg);
  await schema.pgExecFile(withPg, baselineSchema(), "baseline schema.sql");
  const recorded = await withPg(async (c) =>
    (await c.query("select filename from public.schema_migrations order by filename")).rows.map((r) => r.filename));
  assert.deepEqual(recorded, baselineMigrations(), "the baseline schema.sql records the migrations of its own commit");
}

test("an installation from the schema baseline upgrades through the app's runner to today's schema", { skip }, async () => {
  const cluster = await startCluster();
  try {
    const { withPg } = cluster;
    const current = schema.listMigrations(BACKEND);
    const pending = current.filter((m) => !baselineMigrations().includes(m));

    // 1. The trap, stated as a test: applied the naive way (one implicit
    //    transaction per file, which is what `pg` does with a multi-statement
    //    string), today's migration set is NOT applicable — as long as main
    //    carries a statement Postgres refuses inside a transaction block.
    const nonTransactional = pending.filter((m) =>
      /\b(create|drop)\s+index\s+concurrently\b|^\s*vacuum\b/im.test(
        fs.readFileSync(path.join(BACKEND, "migrations", m), "utf8")));
    if (nonTransactional.length > 0) {
      await buildBaselineInstallation(withPg);
      await assert.rejects(
        (async () => {
          for (const m of pending) {
            await withPg((c) => c.query(fs.readFileSync(path.join(BACKEND, "migrations", m), "utf8")));
          }
        })(),
        (err) => {
          assert.equal(err.code, TRANSACTION_BLOCK_ERROR,
            `expected SQLSTATE 25001 from ${nonTransactional.join(", ")} under a one-transaction-per-file runner, got ${err.code}: ${err.message}`);
          return true;
        },
      );
    }

    // 2. The real upgrade: same baseline installation, schema.applySchema.
    await buildBaselineInstallation(withPg);
    const statuses = [];
    await schema.applySchema(withPg, BACKEND, (s) => statuses.push(s));
    assert.deepEqual(statuses, pending.map(() => "Updating Mike…"), "the runner replays each pending migration");
    const ledger = await withPg(async (c) =>
      (await c.query("select filename from public.schema_migrations order by filename")).rows.map((r) => r.filename));
    assert.deepEqual(ledger, current, "the ledger lists every shipped migration after the upgrade");
    await schema.openBackendLogin(withPg, BACKEND);
    const privileges = await withPg(async (c) => (await c.query(`select
      has_table_privilege('service_role', 'public.schema_migrations', 'SELECT') as ledger,
      has_table_privilege('mike_app', 'public.projects', 'SELECT') as data,
      (select rolcanlogin from pg_roles where rolname = 'mike_app') as open`)).rows[0]);
    assert.deepEqual(privileges, { ledger: false, data: true, open: true });
    const upgraded = await fingerprint(withPg);

    // 3. Idempotence: a second boot on the upgraded workspace replays nothing.
    const again = [];
    await schema.applySchema(withPg, BACKEND, (s) => again.push(s));
    assert.deepEqual(again, []);

    // 4. Fresh install through the same runner must land on the same shape —
    //    the schema-drift guarantee, restated for the desktop code path.
    await resetDatabase(withPg);
    const freshStatuses = [];
    await schema.applySchema(withPg, BACKEND, (s) => freshStatuses.push(s));
    assert.deepEqual(freshStatuses, ["Setting up Mike…"]);
    await schema.openBackendLogin(withPg, BACKEND);
    const fresh = await fingerprint(withPg);
    assert.ok(fresh.length > 1000, "fingerprint should describe a real schema");
    if (upgraded !== fresh) {
      const a = upgraded.split("\n"), b = fresh.split("\n");
      const onlyUpgraded = a.filter((l) => !b.includes(l));
      const onlyFresh = b.filter((l) => !a.includes(l));
      assert.fail(
        "upgraded installation and fresh install diverge through the desktop runner\n" +
        `only after upgrade (${onlyUpgraded.length}):\n  ${onlyUpgraded.slice(0, 20).join("\n  ")}\n` +
        `only on fresh install (${onlyFresh.length}):\n  ${onlyFresh.slice(0, 20).join("\n  ")}`);
    }
  } finally {
    await cluster.stop();
  }
});

// A first start that is cut off while schema.sql loads cannot happen through
// this runner (one transaction), but a database that has tables and no ledger
// must not be taken for a finished one: nothing would ever complete it.
test("a half-made schema is started again, and the backend is let in only at the end", {
  skip: !pgAvailable && `bundled postgres not fetched (${PG_BIN})`,
}, async () => {
  const cluster = await startCluster();
  try {
    const { withPg } = cluster;
    await resetDatabase(withPg);
    await schema.pgExec(withPg, "create table public.left_over (id int)", "left over");
    assert.equal(await schema.schemaState(withPg), "partial");
    const login = async () => (await withPg((c) => c.query("select rolcanlogin from pg_roles where rolname = 'mike_app'"))).rows[0].rolcanlogin;
    assert.equal(await login(), false, "a new login for the data starts closed");

    await schema.prepareDatabase(withPg, BACKEND, PASSWORDS);
    assert.equal(await schema.schemaState(withPg), "complete");
    assert.equal(await schema.pgValue(withPg, "select to_regclass('public.left_over') is null"), "true");
    assert.equal(await login(), true);

    // The backend's own login reaches the data and not the ledger.
    const asBackend = async (sql) => {
      const client = new Client({ host: "127.0.0.1", port: cluster.port, user: "mike_app", password: PASSWORDS.app, database: "postgres" });
      await client.connect();
      try { return await client.query(sql); } finally { await client.end(); }
    };
    assert.equal((await asBackend("select count(*)::int as n from public.projects")).rows[0].n, 0);
    await assert.rejects(asBackend("select 1 from public.schema_migrations"), /permission denied/);
  } finally {
    await cluster.stop();
  }
});
