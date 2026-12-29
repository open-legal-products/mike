// Prove that background jobs work without PostgREST: two compiled worker
// processes on one queue, failures, a killed worker, and Postgres going away.
//
//   npm run test:pg-direct:worker --prefix backend [-- --driver=supabase | --auth=builtin]
//
// Builds nothing: run `npm run build --prefix backend` first. Starts its own
// stack on ports from PG_DIRECT_TEST_PORT_BASE (default 29820) and deletes it.
// The same checks run on the supabase driver, for comparison, and with the
// built-in sign-in, where that stack is Postgres and nothing else.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { docx, openApp, sleep, suspiciousLines, until } from "./lib/pg-direct-app.mjs";

const driver = process.argv.includes("--driver=supabase") ? "supabase" : "postgres";
const auth = process.argv.includes("--auth=builtin") ? "builtin" : "supabase";
const app = await openApp({
  driver,
  auth,
  portBase: Number(process.env.PG_DIRECT_TEST_PORT_BASE ?? 29820),
  // The runner's shortest poll, so the run is short.
  extraEnv: { DB_JOBS_POLL_MS: "250" },
});
const { sql } = app;
let failed = false;

async function check(name, body) {
  try {
    console.log(`ok   ${name}${((detail) => (detail ? `: ${detail}` : ""))(await body())}`);
  } catch (error) {
    failed = true;
    console.log(`FAIL ${name}\n     ${error.message.split("\n").slice(0, 6).join("\n     ")}`);
  }
}

const occurrences = (text, part) => text.split(part).length - 1;
const enqueue = async (kind, payload, extra = {}) =>
  (
    await sql("insert into public.db_jobs (kind, payload, max_attempts, run_at) values ($1, $2, $3, $4) returning id", [
      kind,
      JSON.stringify(payload),
      extra.maxAttempts ?? 5,
      extra.runAt ?? new Date(),
    ])
  )[0].id;
const job = async (id) => (await sql("select *, run_at - claimed_at as backoff from public.db_jobs where id = $1", [id]))[0];
const settled = (id, status, timeoutMs = 20_000) =>
  until(`job to be ${status}`, async () => ((row) => row?.status === status && row)(await job(id)), { timeoutMs });

function store(key, content = "x") {
  const file = path.join(app.storage, key);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
}

/** A worker's connection carries its name, so a claim can be traced to it. */
function workerEnv(name) {
  if (driver !== "postgres") return {};
  const url = new URL(app.settings.MIKE_DATABASE_URL);
  url.searchParams.set("application_name", name);
  return { MIKE_DATABASE_URL: url.toString() };
}
const claimsOf = (ids) =>
  sql("select worker, count(*)::int as claims from driver_test.claims where job = any($1::uuid[]) group by worker order by worker", [ids]);

try {
  await app.assertDriver();

  // Every claim, as the database sees it.
  await sql(`
    create schema driver_test;
    create table driver_test.claims (job uuid, attempts int, worker text, at timestamptz default clock_timestamp());
    create function driver_test.record() returns trigger language plpgsql security definer set search_path = '' as $$
    begin
      insert into driver_test.claims (job, attempts, worker) values (new.id, new.attempts, current_setting('application_name'));
      return null;
    end $$;
    create trigger record_claim after update on public.db_jobs for each row
      when (new.status = 'running' and (old.status <> 'running' or old.attempts <> new.attempts))
      execute function driver_test.record();`);

  // --- Two processes, one queue ----------------------------------------------
  const cleanups = [];
  const files = [];
  for (let i = 0; i < 400; i++) {
    const keys = [0, 1, 2].map((n) => `cleanup/${i}/${n}.txt`);
    files.push(...keys.map((key) => store(key)));
    cleanups.push(await enqueue("storage.cleanup", { keys, prefixes: [] }));
  }
  // Text extraction: rows and jobs made by the database's own triggers.
  const versions = [];
  const addDocument = async (line, { stored = true, sha256 = null } = {}) => {
    const key = `documents/${randomUUID()}.docx`;
    const content = await docx(line);
    if (stored) store(key, content);
    const [document] = await sql("insert into public.documents (status) values ('ready') returning id");
    const [version] = await sql(
      `insert into public.document_versions (document_id, storage_path, filename, file_type, size_bytes, version_number, content_sha256)
       values ($1, $2, 'note.docx', 'docx', $3, 1, $4) returning id, text_revision`,
      [document.id, key, content.byteLength, sha256],
    );
    const [queued] = await sql("select id from public.db_jobs where kind = 'document.extract_text' and payload->>'versionId' = $1", [version.id]);
    return { ...version, job: queued?.id };
  };
  for (let i = 0; i < 20; i++) versions.push(await addDocument(`Clause ${i}: the term is ${i + 1} years.`));
  assert.ok(versions.every((version) => version.job), "a new document version queues its text extraction");

  await check("a worker that cannot reach sign-in stops before it claims a job", async () => {
    // With the built-in sign-in there is nothing to reach; a worker set to
    // look for GoTrue's accounts in this database is the same mistake.
    const wrong = auth === "builtin" ? { AUTH_DRIVER: "", SUPABASE_URL: "http://127.0.0.1:9", SUPABASE_SECRET_KEY: "unused" } : { SUPABASE_URL: "" };
    const refused = await app.startWorker("worker-unconfigured", wrong).then(
      () => null,
      (error) => error,
    );
    assert.match(refused?.message ?? "it started", /exited with code 1/);
    const [{ touched }] = await sql("select count(*)::int as touched from public.db_jobs where status <> 'pending' or attempts <> 0");
    assert.equal(touched, 0, "jobs it claimed");
    assert.equal((await sql("select from driver_test.claims")).length, 0);
    return `${cleanups.length + versions.length} due jobs left alone`;
  });

  const [one, two] = await Promise.all([
    app.startWorker("worker-1", workerEnv("worker-1")),
    app.startWorker("worker-2", workerEnv("worker-2")),
  ]);

  await check("worker processes hold only what the worker role is granted", async () => {
    for (const worker of [one, two]) {
      const names = await app.environmentOf(worker);
      for (const withheld of ["DATABASE_URL", "SUPABASE_TEST_DB_URL", "SUPABASE_TEST_SERVICE_ROLE_KEY", "SUPABASE_PUBLISHABLE_KEY", "AUTH_HANDOFF_ENCRYPTION_SECRET", "AUTH_SESSION_SECRET", "MIKE_AUTH_DATABASE_URL"]) {
        assert.ok(!names.has(withheld), `${worker.name} was given ${withheld}`);
      }
      assert.equal(names.has("MIKE_DATABASE_URL"), driver === "postgres");
      assert.equal(names.has("MIKE_ACCOUNTS_DATABASE_URL"), auth === "builtin");
      for (const name of ["SUPABASE_URL", "SUPABASE_SECRET_KEY"]) assert.equal(names.has(name), auth === "supabase", name);
      assert.ok(names.has("SENTRY_DISABLED"));
      assert.match(worker.text(), /\[sentry\] disabled/);
    }
    return "no owner credential under any name, no publishable key; error reporting off";
  });

  await check("two processes share 420 jobs and claim each one once", async () => {
    const ids = [...cleanups, ...versions.map((version) => version.job)];
    await until(
      "the queue to drain",
      async () => (await sql("select count(*)::int as n from public.db_jobs where id = any($1::uuid[]) and status in ('pending', 'running')", [ids]))[0].n === 0,
      { timeoutMs: 120_000 },
    );
    const [{ runs, twice }] = await sql(
      "select count(*)::int as runs, (count(*) - count(distinct job))::int as twice from driver_test.claims where job = any($1::uuid[])",
      [ids],
    );
    assert.equal(runs, ids.length);
    assert.equal(twice, 0);
    // finished_at is the worker's clock, in whole milliseconds.
    const wrong = await sql(
      `select kind, status, attempts, last_error, finished_at - claimed_at as took from public.db_jobs where id = any($1::uuid[])
       and (status <> 'done' or attempts <> 1 or last_error is not null or finished_at is null or finished_at < date_trunc('milliseconds', claimed_at))`,
      [ids],
    );
    assert.deepEqual(wrong.slice(0, 3), [], `${wrong.length} rows not finished cleanly on the first attempt`);
    assert.equal(files.filter((file) => existsSync(file)).length, 0, "files the jobs should have deleted");
    const shares = await claimsOf(ids);
    if (driver === "postgres") {
      assert.deepEqual(shares.map((share) => share.worker), ["worker-1", "worker-2"], "both processes claimed jobs");
    }
    return shares.map((share) => `${share.worker || "postgrest"} ${share.claims}`).join(", ");
  });

  await check("extracted text was published by the jobs", async () => {
    const texts = await sql(
      "select status, text_content as text from public.document_version_texts where version_id = any($1::uuid[])",
      [versions.map((version) => version.id)],
    );
    assert.equal(texts.length, versions.length);
    assert.ok(texts.every((row) => row.status === "ready" && /^Clause \d+: the term is \d+ years\.$/.test(row.text.trim())));
    return `${texts.length} texts`;
  });

  await check("a deletion job erases an account and all that hangs on it", async () => {
    const [leaving, staying] = await Promise.all(
      ["leaving", "staying"].map((name) => app.createAccount({ email: `${name}@example.com`, password: randomUUID(), name })),
    );
    const counts = async (user) =>
      (
        await sql(
          `select (select count(*) from auth.users where id = $1)::int as accounts,
             (select count(*) from public.user_profiles where user_id = $1)::int as profiles,
             (select count(*) from public.projects where user_id = $1)::int as projects`,
          [user],
        )
      )[0];
    for (const user of [leaving, staying]) await sql("insert into public.projects (user_id, name) values ($1, 'Matter')", [user]);
    // As the API queues it. With the built-in sign-in, on the login that records
    // the request where the queue's own login cannot write.
    const request = async (user, email) =>
      auth === "builtin"
        ? (await app.sqlAs("MIKE_ACCOUNTS_DATABASE_URL", "select public.builtin_auth_request_deletion($1) as id", [user]))[0].id
        : enqueue("account.delete", { userId: user, userEmail: email });
    if (auth === "builtin") {
      // All that mike_app can write is not enough to have an account deleted.
      const forge = (user) =>
        app.sqlAs("MIKE_DATABASE_URL", "insert into public.db_jobs (kind, payload) values ('account.delete', $1) returning id", [JSON.stringify({ userId: user })]);
      const refused = await settled((await forge(staying))[0].id, "failed");
      assert.equal(refused.last_error, "This job is not a deletion the account asked for");
      assert.equal(refused.attempts, 1);
      assert.deepEqual({ ...(await counts(staying)) }, { accounts: 1, profiles: 1, projects: 1 });
    }
    // Shares are the address's, not the account's.
    const [{ id: matter }] = await sql("select id from public.projects where user_id = $1", [staying]);
    const share = () => sql("insert into public.project_access_grants (project_id, email, role) values ($1, 'leaving@example.com', 'editor')", [matter]);
    const shared = async () => (await sql("select count(*)::int as n from public.project_access_grants where project_id = $1", [matter]))[0].n;
    await share();
    const first = await request(leaving, "leaving@example.com");
    const row = await settled(first, "done", 60_000);
    assert.equal(row.last_error, null);
    assert.deepEqual({ ...(await counts(leaving)) }, { accounts: 0, profiles: 0, projects: 0 });
    assert.deepEqual({ ...(await counts(staying)) }, { accounts: 1, profiles: 1, projects: 1 });
    assert.equal(await shared(), 0, "what was shared with the account");
    // By the time it runs again the address is somebody else's. The queue's row
    // still names it, or whoever can write the queue sees to it that it does.
    if (auth === "builtin") {
      await app.createAccount({ email: "leaving@example.com", password: randomUUID(), name: "next" });
      await share();
      await sql("update public.db_jobs set payload = payload || '{\"userEmail\": \"leaving@example.com\"}' where id = $1", [first]);
    }
    // Run again, as after a crash that lost the result: nothing left to do.
    await sql("update public.db_jobs set status = 'pending', attempts = 0, run_at = now(), finished_at = null where id = $1", [first]);
    assert.equal((await settled(first, "done", 60_000)).last_error, null);
    if (auth === "builtin") assert.equal(await shared(), 1, "what is shared with the address's new owner");
  });

  // --- Failures ---------------------------------------------------------------
  await check("an unknown kind fails at once", async () => {
    const row = await settled(await enqueue("no.such.kind", {}), "failed");
    assert.equal(row.last_error, "unknown job kind: no.such.kind");
    assert.equal(row.attempts, 1);
    assert.ok(row.finished_at);
  });

  await check("a refusal is final and runs the kind's failure hook", async () => {
    const version = await addDocument("never stored", { stored: false });
    const row = await settled(version.job, "failed");
    assert.equal(row.last_error, "document_text_source_unavailable");
    assert.equal(row.attempts, 1);
    const [text] = await sql("select status, error_code from public.document_version_texts where version_id = $1", [version.id]);
    assert.deepEqual({ ...text }, { status: "failed", error_code: "source_unavailable" });
  });

  await check("a fault is retried with backoff until its attempts are spent", async () => {
    const version = await addDocument("changed underneath", { sha256: "0".repeat(64) });
    const { max_attempts: max } = await job(version.job);
    const waits = [];
    for (let attempt = 1; attempt < max; attempt++) {
      const row = await until(`attempt ${attempt}`, async () => ((r) => r.status === "pending" && r.attempts === attempt && r)(await job(version.job)));
      assert.equal(row.last_error, "document_text_source_changed");
      assert.equal(row.finished_at, null);
      const seconds = (new Date(row.run_at) - new Date(row.claimed_at)) / 1000;
      assert.ok(Math.abs(seconds - 30 * 3 ** (attempt - 1)) < 5, `attempt ${attempt} waits ${seconds}s`);
      waits.push(Math.round(seconds));
      await sql("update public.db_jobs set run_at = now() where id = $1", [version.job]);
    }
    const row = await settled(version.job, "failed");
    assert.equal(row.attempts, max);
    assert.equal(row.last_error, "document_text_source_changed");
    assert.ok(row.finished_at);
    const [text] = await sql("select status from public.document_version_texts where version_id = $1", [version.id]);
    assert.equal(text.status, "failed");
    return `waited ${waits.join("s, ")}s; failed on attempt ${max}`;
  });

  await check("a retry succeeds once the fault is gone", async () => {
    const file = store("locked/kept.txt");
    chmodSync(path.dirname(file), 0o500);
    const id = await enqueue("storage.cleanup", { keys: ["locked/kept.txt"], prefixes: [] });
    const row = await until("the first attempt", async () => ((r) => r.status === "pending" && r.attempts === 1 && r)(await job(id)));
    assert.match(row.last_error, /1\/1 deletes failed/);
    chmodSync(path.dirname(file), 0o700);
    await sql("update public.db_jobs set run_at = now() where id = $1", [id]);
    const done = await settled(id, "done");
    assert.equal(done.attempts, 2);
    assert.equal(done.last_error, null);
    assert.ok(!existsSync(file));
  });

  // --- A killed worker --------------------------------------------------------
  const longJob = async (name, count) => {
    const keys = Array.from({ length: count }, (_, i) => `${name}/${i}.txt`);
    for (const key of keys.slice(-20)) store(key);
    return enqueue("storage.cleanup", { keys, prefixes: [] });
  };
  await check("a job whose process was killed is taken over once its claim is stale", async () => {
    await app.stop(two);
    assert.equal(two.code, 0, "SIGTERM ends a worker with exit code 0");
    const id = await longJob("killed", 150_000);
    await settled(id, "running");
    await app.stop(one, "SIGKILL");
    const heir = await app.startWorker("worker-3", workerEnv("worker-3"));
    await sleep(1_500);
    const held = await job(id);
    assert.equal(held.status, "running", "a fresh claim is respected");
    assert.equal(held.attempts, 1);
    await sql("update public.db_jobs set claimed_at = now() - interval '11 minutes' where id = $1", [id]);
    const done = await settled(id, "done", 60_000);
    assert.equal(done.attempts, 2);
    assert.ok(!existsSync(path.join(app.storage, "killed/149999.txt")));
    if (driver === "postgres") assert.deepEqual((await claimsOf([id])).map((c) => c.worker), ["worker-1", "worker-3"]);
    await app.stop(heir);
  });

  // --- Postgres goes away -----------------------------------------------------
  await check("an outage is reported once, retried politely, and recovered from", async () => {
    const worker = await app.startWorker("worker-4", workerEnv("worker-4"));
    const busy = await longJob("outage", 150_000);
    await settled(busy, "running");
    const before = worker.text().length;
    const log = () => worker.text().slice(before);

    await app.stopPostgres();
    const stoppedAt = Date.now();
    await until("the claim to fail", () => log().includes("[dbq] claim failed"));
    // Something that accepts and hangs up, to count who still knocks: a loop
    // without backoff would show as hundreds of connections.
    let knocks = 0;
    const door = createServer((socket) => ((knocks += 1), socket.destroy()));
    await sleep(8_000);
    if (driver === "postgres") await new Promise((resolve) => door.listen(app.ports.postgres, "127.0.0.1", resolve));
    await sleep(25_000);
    if (driver === "postgres") await new Promise((resolve) => door.close(resolve));

    assert.ok(!worker.exited, "the process survived the outage");
    assert.equal(occurrences(log(), "[dbq] claim failed"), 1, "claim failures logged as errors");
    assert.equal(occurrences(log(), "[upload-worker] iteration failed"), 1, "upload claim failures logged as errors");
    assert.ok(knocks <= 12, `${knocks} connection attempts in 25s`);

    await app.up();
    const outage = Math.round((Date.now() - stoppedAt) / 1000);
    const id = await enqueue("storage.cleanup", { keys: [], prefixes: [] });
    const done = await settled(id, "done", 70_000);
    assert.equal(done.attempts, 1);
    assert.match(log(), /\[dbq\] claim recovered after/);

    // The job that was running could not record its result; as on any crash,
    // its claim goes stale and it runs again.
    const orphan = await job(busy);
    if (orphan.status === "running") {
      await sql("update public.db_jobs set claimed_at = now() - interval '11 minutes' where id = $1", [busy]);
    }
    assert.ok((await settled(busy, "done", 60_000)).attempts <= 2);
    await app.stop(worker);
    assert.equal(worker.code, 0);
    return `${outage}s down, 1 error line per loop${driver === "postgres" ? `, ${knocks} connection attempts in 25s` : ""}, job in flight was ${orphan.status}`;
  });

  await check("a worker refuses to start as a role that cannot run the backend", async () => {
    if (driver !== "postgres") return "not applicable to this driver";
    const refused = await app.startWorker("worker-owner", { MIKE_DATABASE_URL: app.ownerUrl }).then(
      () => null,
      (error) => error,
    );
    assert.match(refused?.message ?? "it started", /exited with code 1/);
  });

  await check("a worker refuses to start with a login that can do more than its job", async () => {
    if (auth !== "builtin") return "not applicable to this sign-in";
    // The API's login where the worker's belongs, and one that was granted too much.
    const refusal = (name, extra) => app.startWorker(name, extra).then(() => "it started", (error) => error.message);
    assert.match(await refusal("worker-auth", { MIKE_ACCOUNTS_DATABASE_URL: app.settings.MIKE_AUTH_DATABASE_URL }), /exited with code 1/);
    await sql("grant execute on function public.builtin_auth_get_user(uuid) to mike_app");
    assert.match(await refusal("worker-granted", {}), /exited with code 1/);
    await sql("revoke execute on function public.builtin_auth_get_user(uuid) from mike_app");
  });

  await app.assertDriver();
  // Outside the outage, no line may name PostgREST or an unsupported call.
  const lines = [one, two].flatMap((worker) => suspiciousLines(worker.text()));
  await check("nothing unexpected in the logs", async () => assert.deepEqual(lines.slice(0, 5), []));
} catch (error) {
  failed = true;
  console.log(`FAIL ${error.stack}`);
} finally {
  const kept = await app.close({ keep: failed });
  if (kept) console.log(`Logs are in ${kept}`);
}
console.log(failed ? "FAILED" : `All worker checks passed on DB_DRIVER=${driver}${auth === "builtin" ? " AUTH_DRIVER=builtin, with only Postgres running" : ""}`);
process.exit(failed ? 1 : 0);
