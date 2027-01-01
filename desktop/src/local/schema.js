// Prepares the local database: what Docker Compose's db-roles and db-init do
// for a self-hosted install (backend/scripts/compose-db-roles.sh and
// docker-compose.yml), run through the pure-JS `pg` client because the
// bundled Postgres ships no psql.
//
//   1. the backend's logins and roles      plain-postgres-prelude.sql
//   2. the tables sign-in keeps people in  builtin-auth.sql
//   3. the product schema                  schema.sql, or the migrations a
//                                          database from an earlier version
//                                          of the app has not applied
//   4. what the backend's login may not    direct-driver-grants.sql
//      keep, then the login is opened
//
// The backend's login for the data, mike_app, is closed while 3 runs and is
// opened only when it has finished, so a start that fails part-way leaves no
// backend able to reach a half-made schema.
//
// This module deliberately knows nothing about ports, secrets or processes:
// every function takes `withPg`, a `(fn) => Promise` that hands `fn` a
// connected `pg` Client. The supervisor binds it to the running local
// Postgres; upgrade.test.js binds it to a throwaway cluster started from
// the same bundled binaries, so the exact code that migrates a user's
// workspace is what CI exercises against an old schema baseline.

const fs = require("fs");
const path = require("path");
const { runSqlFile } = require("./sql");
const { runPsqlScript } = require("./psql");

async function pgValue(withPg, sql) {
  return withPg(async (client) => {
    const res = await client.query(sql);
    const row = res.rows?.[0];
    return row ? String(Object.values(row)[0]) : "";
  });
}

// The error that says which step failed keeps the one that says why.
const failed = (label, err) =>
  new Error(`${label} failed: ${String(err.message).slice(0, 2000)}`, { cause: err });

async function pgExec(withPg, sql, label = "sql") {
  try {
    await withPg((client) => client.query(sql));
  } catch (err) {
    throw failed(label, err);
  }
}

// schema.sql and migration files: the `pg` simple protocol runs a
// multi-statement string as ONE implicit transaction, which is the
// all-or-nothing a migration runner wants — except the migrations are
// written for psql and may carry statements Postgres refuses inside a
// transaction block (`CREATE INDEX CONCURRENTLY`). runSqlFile (./sql.js)
// retries such a file statement by statement.
async function pgExecFile(withPg, sql, label = "sql") {
  try {
    await withPg((client) => runSqlFile((text) => client.query(text), sql));
  } catch (err) {
    throw failed(label, err);
  }
}

/** One of the backend's own psql scripts, with the variables it is given. */
async function pgRunScript(withPg, backendDir, name, variables = {}) {
  const script = fs.readFileSync(path.join(backendDir, "scripts", name), "utf8");
  try {
    await withPg((client) => runPsqlScript(client, script, variables));
  } catch (err) {
    throw failed(name, err);
  }
}

/**
 * The roles the schema is written against, the backend's three logins with
 * these passwords, and the tables its sign-in keeps people in. Safe to run on
 * every start; it leaves mike_app open or closed as it was, and a new one
 * closed.
 *
 * @param {{ app: string, auth: string, accounts: string }} passwords
 */
async function prepareRoles(withPg, backendDir, passwords) {
  await pgRunScript(withPg, backendDir, "plain-postgres-prelude.sql", {
    auth_driver: "builtin",
    mike_app_password: passwords.app,
    mike_auth_password: passwords.auth,
    mike_accounts_password: passwords.accounts,
    mike_app_opens_later: "1",
  });
  await pgRunScript(withPg, backendDir, "builtin-auth.sql");
}

/** Before the schema changes: nothing reaches the data as the backend. */
async function closeBackendLogin(withPg) {
  await pgExec(withPg, `
    begin;
    alter role mike_app nologin;
    revoke service_role from mike_app;
    commit;
    select pg_terminate_backend(pid, 5000) from pg_stat_activity where usename = 'mike_app';
  `, "closing the backend's login");
}

/** After it: take back what a migration may have granted, then let it in. */
async function openBackendLogin(withPg, backendDir) {
  await pgRunScript(withPg, backendDir, "direct-driver-grants.sql");
  await pgExec(withPg, "begin; grant service_role to mike_app; alter role mike_app login; commit;",
    "opening the backend's login");
}

function listMigrations(backendDir) {
  const migrationsDir = path.join(backendDir, "migrations");
  return fs.existsSync(migrationsDir)
    ? fs.readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()
    : [];
}

// none:     no tables yet
// partial:  tables, but no filled ledger, which schema.sql writes last
// complete: schema.sql finished; the migrations take it from here
async function schemaState(withPg) {
  const tables = Number(await pgValue(withPg,
    "select count(*) from pg_class where relnamespace = to_regnamespace('public') and relkind = 'r'"));
  if (tables === 0) return "none";
  if ((await pgValue(withPg, "select to_regclass('public.schema_migrations') is not null")) !== "true") return "partial";
  return Number(await pgValue(withPg, "select count(*) from public.schema_migrations")) > 0 ? "complete" : "partial";
}

const literal = (value) => `'${value.replace(/'/g, "''")}'`;

// A new database gets schema.sql, which already holds every shipped
// migration and records them all in public.schema_migrations (the repo's
// contract, checked by schema-drift.yml). A database made by an earlier
// version of the app gets only the migrations that ledger has not seen, each
// with its ledger row.
async function applySchema(withPg, backendDir, status = () => {}) {
  let state = await schemaState(withPg);
  if (state === "partial") {
    // schema.sql is not repeatable, so a half-loaded one cannot be finished,
    // only started again. It runs in one transaction here and never leaves
    // one; with no ledger there is no work of anybody's in it either.
    await pgExec(withPg, `
      begin;
      drop schema public cascade;
      create schema public authorization pg_database_owner;
      grant usage on schema public to public;
      commit;
    `, "discarding a half-made schema");
    state = "none";
  }
  if (state === "none") {
    status("Setting up Mike…");
    await pgExecFile(withPg, fs.readFileSync(path.join(backendDir, "schema.sql"), "utf8"), "schema.sql");
  }
  const applied = new Set(await withPg(async (client) =>
    (await client.query("select filename from public.schema_migrations")).rows.map((row) => row.filename)));
  for (const migration of listMigrations(backendDir)) {
    if (applied.has(migration)) continue;
    status("Updating Mike…");
    // Record a transactional file in its own transaction; for files that
    // require autocommit, runSqlFile keeps this insert after every statement.
    const ledger = `insert into public.schema_migrations (filename) values (${literal(migration)}) on conflict do nothing;`;
    await pgExecFile(withPg,
      `${fs.readFileSync(path.join(backendDir, "migrations", migration), "utf8")}\n${ledger}`, migration);
  }
}

/** Everything above, in order. */
async function prepareDatabase(withPg, backendDir, passwords, status = () => {}) {
  await prepareRoles(withPg, backendDir, passwords);
  await closeBackendLogin(withPg);
  await applySchema(withPg, backendDir, status);
  await openBackendLogin(withPg, backendDir);
}

module.exports = {
  pgValue,
  pgExec,
  pgExecFile,
  prepareRoles,
  closeBackendLogin,
  openBackendLogin,
  listMigrations,
  schemaState,
  applySchema,
  prepareDatabase,
};
