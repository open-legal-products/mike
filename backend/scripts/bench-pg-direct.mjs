#!/usr/bin/env node
// Time the same requests on both database drivers:
//
//   npm run bench:pg-direct --prefix backend
//
// Two copies of the API, started by scripts/run-role.sh, share one throwaway
// database: one goes through PostgREST, the other straight to Postgres. Each
// request is made --sequential times (200) one after another, then --burst
// times (400) by --clients (50) at once, the drivers taking turns so that
// neither has the warmer machine. Prints milliseconds and the most connections
// each had open. Exits non-zero only if an answer is not a 200: this compares,
// it does not judge. Ports from PG_DIRECT_TEST_PORT_BASE (default 29860).

import { openApp, sleep } from "./lib/pg-direct-app.mjs";
import { Person, Recorder } from "./lib/pg-direct-client.mjs";

const option = (name, fallback) => Number(process.argv.find((argument) => argument.startsWith(`--${name}=`))?.split("=")[1] ?? fallback);
const [sequential, burst, clients] = [option("sequential", 200), option("burst", 400), option("clients", 50)];
const portBase = Number(process.env.PG_DIRECT_TEST_PORT_BASE ?? 29860);

// What a law firm's busiest account might hold.
const SEED = `
  insert into public.projects (user_id, name, updated_at, created_at)
    select $1, 'Matter ' || n, now() - n * interval '1 hour', now() - n * interval '1 day' from generate_series(1, 300) n;
  insert into public.documents (user_id, project_id, status)
    select $1, p.id, 'ready' from public.projects p cross join generate_series(1, 20) where p.user_id = $1;
  insert into public.documents (user_id, library_kind, status) select $1, 'file', 'ready' from generate_series(1, 1000);
  insert into public.document_versions (document_id, storage_path, source, version_number, filename)
    select id, 'bench/' || id, 'upload', 1, 'Lease ' || row_number() over (order by id) || '.docx' from public.documents where user_id = $1;
  delete from public.db_jobs;
  update public.documents d set current_version_id = v.id from public.document_versions v where v.document_id = d.id and d.user_id = $1;
  insert into public.chats (user_id, title, created_at, updated_at)
    select $1, 'Chat ' || n, now() - n * interval '1 hour', now() - n * interval '1 hour' from generate_series(1, 1000) n;
  insert into public.audit_events (user_id, user_email, action, status, title, created_at)
    select $1, 'bench@example.com', 'chat.message', 'success', 'Event ' || n, now() - n * interval '1 minute' from generate_series(1, 5000) n;
`;

const REQUESTS = [
  ["signed-in profile", "/user/profile"],
  ["project list (RPC)", "/projects?view=summary&limit=40"],
  ["every project with its documents", "/projects?include=documents"],
  ["project filter options (RPC)", "/projects/filter-options"],
  ["library page", "/library/files?limit=40"],
  ["library search", "/library/files?view=search&search=7&limit=40"],
  ["chat list", "/chat?limit=40"],
  ["audit page with a count", "/audit?page=3"],
];

const quantile = (times, q) => times[Math.min(times.length - 1, Math.ceil(q * times.length) - 1)];
const summary = (times) => {
  times.sort((a, b) => a - b);
  return `${quantile(times, 0.5).toFixed(1).padStart(8)}${quantile(times, 0.95).toFixed(1).padStart(8)}`;
};

const app = await openApp({ driver: "supabase", portBase, extraEnv: { RATE_LIMIT_GENERAL_MAX: "10000000", RATE_LIMIT_AUTH_LOGIN_MAX: "1000" } });
const failures = new Map();
try {
  const drivers = [
    { name: "supabase", role: "authenticator", url: app.apiUrl, api: await app.startApi() },
    {
      name: "postgres",
      role: "mike_app",
      url: `http://localhost:${portBase + 5}`,
      api: await app.startApi({ DB_DRIVER: "postgres", MIKE_DATABASE_URL: app.settings.MIKE_DATABASE_URL, PORT: String(portBase + 5) }, "api-postgres"),
    },
  ];
  const user = new Person("bench", app.apiUrl, new Recorder());
  const { user: account } = await user.post("/auth/signup", { json: { email: "bench@example.com", password: "pg-direct Passw0rd!" }, expect: 201 });
  for (const statement of SEED.split(";").filter((text) => text.trim())) await app.sql(statement, statement.includes("$1") ? [account.id] : []);
  await app.sql("vacuum analyze");

  const headers = user.headers();
  async function once(driver, url) {
    const from = performance.now();
    const response = await fetch(`${driver.url}${url}`, { headers });
    await response.arrayBuffer();
    if (response.status !== 200) {
      failures.set(`${driver.name} ${url} answered ${response.status}`, (failures.get(`${driver.name} ${url} answered ${response.status}`) ?? 0) + 1);
    }
    return performance.now() - from;
  }
  let watching = true;
  const peak = {};
  const watch = (async () => {
    while (watching) {
      for (const { usename, count } of await app.sql("select usename, count(*)::int from pg_stat_activity where usename in ('authenticator', 'mike_app') group by 1")) {
        peak[usename] = Math.max(peak[usename] ?? 0, count);
      }
      await sleep(20);
    }
  })().catch(() => {}); // The pool closed: whatever closed it is the news.

  console.log(`Milliseconds; ${sequential} requests in a row, then ${burst} by ${clients} clients\n`);
  console.log(`${"".padEnd(44)}${"driver".padEnd(10)}${"p50".padStart(8)}${"p95".padStart(8)}${"p50 @".padStart(8)}${"p95 @".padStart(8)}`);
  for (const [what, url] of REQUESTS) {
    for (const driver of drivers) for (let n = 0; n < 20; n++) await once(driver, url);
    const times = Object.fromEntries(drivers.map(({ name }) => [name, { row: [], burst: [] }]));
    for (let turn = 0; turn < 4; turn++) {
      for (const driver of drivers) for (let n = 0; n < sequential / 4; n++) times[driver.name].row.push(await once(driver, url));
    }
    for (let turn = 0; turn < 2; turn++) {
      for (const driver of drivers) {
        let left = burst / 2;
        await Promise.all(Array.from({ length: clients }, async () => { while (left-- > 0) times[driver.name].burst.push(await once(driver, url)); }));
      }
    }
    for (const { name } of drivers) console.log(`${what.padEnd(44)}${name.padEnd(10)}${summary(times[name].row)}${summary(times[name].burst)}`);
  }
  watching = false;
  await watch;
  for (const { name, role, api } of drivers) {
    console.log(`${name}: at most ${peak[role] ?? 0} connections as ${role}; ${api.text().match(/PGRST003/g)?.length ?? 0} waits for a connection given up`);
  }
  for (const [failure, times] of failures) console.log(`${failure}, ${times} times`);
} catch (error) {
  console.error(error);
  failures.set("the benchmark stopped", 1);
} finally {
  const kept = await app.close({ keep: failures.size > 0 });
  if (kept) console.log(`Logs are in ${kept}`);
}
process.exit(failures.size > 0 ? 1 : 0);
