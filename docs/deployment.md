# Manual and production deployment

Use this path when connecting Mike to managed Supabase and S3-compatible
storage instead of the infrastructure bundled with Docker Compose.

To run everything on Vercel with a Marketplace Supabase project instead, see
[Deploy on Vercel](vercel.md).

## Prerequisites

- Node.js 22.24 or newer, the release with Node's security fixes of
  9 December 2026. The backend refuses to start on an older Node.
- npm and Git
- A Supabase project
- An S3-compatible bucket: Amazon S3, Cloudflare R2, MinIO or another
  ([Object storage](#object-storage))
- At least one supported model-provider API key, or an accessible Ollama server
- Optional: CourtListener bulk data for case-law tools without a token (each
  user can instead add their own CourtListener token in Settings > Connectors)
- LibreOffice for legacy `.doc` and `.ppt` files (their PDF preview and text
  extraction). `.docx` and `.pptx` files are rendered in the browser and never
  need it.

## Database setup

Every Mike database records the migrations it has applied in
`public.schema_migrations`, one row per file in `backend/migrations/`.
`backend/scripts/migrate.sh` reads that table and applies only the files it
does not list, in filename order, adding a row after each one succeeds. The
script needs bash and `psql`, and a `DATABASE_URL` for a role that owns the
`public` schema: on Supabase, the `postgres` direct or session-pooler
connection string (not the transaction pooler).

### Fresh install

Run the contents of `backend/schema.sql` in the Supabase SQL editor (or with
`psql`). It contains the complete current database shape and records every
migration it already includes, so there is nothing to apply afterwards.

### Upgrading an existing deployment

Do not run the complete schema over production data. Back up the database,
then check and apply what is pending:

```bash
export DATABASE_URL='postgresql://postgres:<password>@<host>:5432/postgres'
backend/scripts/migrate.sh status   # lists pending files; exits 2 if any
backend/scripts/migrate.sh up
```

`up` stops at the first migration that fails; that file and everything after
it stay pending, so fix the cause and run `up` again. Each file runs in a
transaction with its ledger row, so a failed one leaves nothing behind. The
exceptions are files that manage their own transaction, use `create index
concurrently`, or carry a `-- migrate:no-transaction` line (`up` prints "(no
transaction)" for them): a failure there can leave part of the file applied,
so restore the backup, or finish that file by hand and record it with `mark`
(below).

A wrapped file holds its table locks until it commits. On a busy database,
set a lock timeout so a migration that cannot get its locks fails and rolls
back instead of queueing application queries behind it, then retry:

```bash
PGOPTIONS='-c lock_timeout=10s' backend/scripts/migrate.sh up
```

The runner holds a PostgreSQL advisory lock while it writes, so a second run
against the same database (Compose's `db-init` and an operator, or two deploy
jobs) waits for the first, then skips what it applied. A waiting run names the
session holding the lock (its sessions show as `migrate.sh` in
`pg_stat_activity`) and gives up after `MIGRATE_LOCK_WAIT` seconds (default
900). The lock needs a session connection, which is why the transaction pooler
will not do; the runner refuses a URL on its port, 6543.

`status` and `up` also warn about two kinds of mismatch. A file that "has
changed since it was applied" was edited after you ran it. A file "recorded as
applied but not in backend/migrations" was usually renamed after you ran it,
so its new name now shows as pending: if it is the same migration, record the
new name with `mark` instead of running it a second time.

To apply a migration some other way, such as in the SQL editor, record it
afterwards so the runner skips it:

```bash
backend/scripts/migrate.sh mark <file>.sql
```

or, in the SQL editor, `insert into public.schema_migrations (filename) values
('<file>.sql');`. To see what a database has run:

```sql
select filename, applied_at, checksum is not null as run_by_migrate_sh
from public.schema_migrations
order by filename;
```

### New Compose installs do without Supabase

A new Compose install runs ordinary Postgres. Its backend connects to it directly
instead of through Supabase's data API, and signs people in itself, with Better Auth,
instead of through Supabase Auth ([Plain Postgres](plain-postgres.md)). **Existing
deployments do not change.** What decides is `MIKE_DATABASE_URL` and `AUTH_DRIVER`,
which none of them has:

- **A managed Supabase project, Vercel, or your own servers:** nothing to do.
- **A Compose install:** nothing to do for this change (its Supabase needs a
  [JWT secret of its own](#the-bundled-supabases-jwt-secret) first, if it has none
  yet). It stays on Supabase's Postgres image, sign-in and data API, with its data and
  accounts, and there is no supported way yet to move it. Leave its
  `.env` as it is; do not copy today's `.env.example` over it. If somebody does,
  `db-guard` stops the start before any database is touched. The first
  `docker compose up -d` recreates the database, gateway, backend and web
  containers once, because their definitions changed, so Mike is away for a
  moment; the data volume stays.

The backend now stops at once, instead of trying again for a while, when `DB_DRIVER`
or `MIKE_DATABASE_URL` is set to something it cannot use.

### Install is behind on migrations

A backend started against a database that is missing some of
`backend/migrations/` keeps running, but anything that needs a missing
function, table or column fails. Requests answer `503` with code
`schema_out_of_date` ("The server's database needs an update"), and the
backend logs `[schema-out-of-date]` warnings naming the PostgREST/SQLSTATE
code (`PGRST202` function, `PGRST203` function signature, `PGRST204` or
`42703` column, `PGRST205` table, `42P01` relation). With error reporting on,
Sentry shows an error with `schema_out_of_date` and the code in its title,
for example `Failure in maintenance.document_text / stale-sweep /
schema_out_of_date / PGRST202`; a request's event also names its method,
route and `503`. Each is sent once per process per request route or
background operation (sweeps, upload-session deadline extension), so its
event count does not measure how often it happens; while the failures go on,
the log repeats a `[schema-out-of-date] <key>: still failing` line at most
once an hour with the number of failures since the last line, and each
failed request also logs an `[http/schema-out-of-date]` line. Run
`backend/scripts/migrate.sh status` to list what is pending, apply it with
`backend/scripts/migrate.sh up`, reload the PostgREST schema cache (`notify
pgrst, 'reload schema';`), and restart the backend. If `migrate.sh status`
shows nothing pending, a `schema_out_of_date` event is a bug in Mike (a
query naming a column that does not exist, or a migration that left an old
function overload behind): report it.

### Supabase Auth (GoTrue) unreachable

When the backend cannot reach GoTrue (no answer, or a 502/503/504 from a
gateway in front of it), signed-in requests answer `503` with code
`upstream_unavailable` and `retry-after: 5` instead of signing anyone out;
the web app keeps the session and retries. A GoTrue `500` is GoTrue failing
on something of ours and stays a reported `500`. Sentry receives one
`upstream-unavailable` event per process per failure class (no answer, 502,
503, 504), again at most once per 15 minutes while that class keeps failing
or keeps coming back, and a class that returns after a quiet 15 minutes is
reported as a new outage. Every replica reports for itself, so the event
count is replicas × classes × 15-minute windows, not the number of failed
requests; the quiet repeats are counted in an `[upstream-unavailable] still
failing` log line at most once a minute.

### Upgrading to the non-root backend image

From this release the backend image runs as `mike-backend` (uid 10002) instead
of root, and starts the document parser and LibreOffice as `mike-parser`
through a setuid helper. For a Compose install nothing needs to change:
`docker compose up` creates the new `storage_cors_policy` volume, which the
image's user can write, and the old `<project>_storage_cors` volume is no
longer used (`docker volume rm <project>_storage_cors` removes it). Other
deployments should check that:

- the runtime allows setuid and keeps `CAP_SETUID`, `CAP_SETGID` and
  `CAP_SYS_CHROOT` (see "The parser's own user");
- the container's user is not overridden with an explicit group such as
  `10002:10002`;
- every directory the backend writes to (`STORAGE_FS_ROOT`,
  `RAW_LLM_STREAM_LOG_DIR`, any bind mount) is writable by uid 10002.

The startup log names each of these problems if it finds one. To go back to
the previous behaviour without rebuilding, run the backend container as root
(`user: "0"` in Compose, `--user 0` with `docker run`): conversions use the
old root path and a warning is logged. That path still needs `chroot`: on a
host that does not grant `CAP_SYS_CHROOT`, Office conversion is unavailable
as root too, because LibreOffice is never run outside its jail.

### Before upgrading: secrets copied from the template

The backend refuses to start when `DOWNLOAD_SIGNING_SECRET` or
`USER_API_KEYS_ENCRYPTION_SECRET` still holds the `backend/.env.example`
placeholder, a whitespace-only value, or a value shorter than 32 characters
after trimming whitespace. A deployment that copied the template verbatim
was running with publicly known secrets: download and
blob tokens could be forged, and user-supplied provider API keys were
encrypted under a key derived from a public string. The startup error names
the variable; generate a real value for each and restart:

```bash
openssl rand -hex 32   # once per variable
```

Releases after v2.1.0 add two more startup checks, applied only with
`NODE_ENV=production`. Outside production nothing changes: the two secrets may
be left unset (the download and API-key features then fail on first use), and
the local demo keys are accepted. A production deployment is affected when:

- `DOWNLOAD_SIGNING_SECRET` or `USER_API_KEYS_ENCRYPTION_SECRET` is unset or
  empty. Older versions booted and then failed every download link and every
  saved provider, connector or Google credential. The backend now refuses to
  start with `<VARIABLE> is required in production`. Generate each value with
  `openssl rand -hex 32` before upgrading.
- `SUPABASE_SECRET_KEY`, `SUPABASE_PUBLISHABLE_KEY` or `SUPABASE_ANON_KEY`
  holds one of Supabase's published demo keys (the anon and service_role JWTs
  that `docker-compose.yml` and `supabase start` ship, signed with a publicly
  known JWT secret, so anyone who can reach the Supabase gateway can mint a
  service_role token). The backend refuses to start with `<VARIABLE> is a
  published Supabase demo key`. A hosted Supabase project already has its own
  keys; use them. For the bundled Compose Supabase, run
  `npm run setup:secrets` (see "The bundled Supabase's JWT secret").

Releases after v2.2.0 change the bundled Compose Supabase. A Compose install
is affected as follows:

- `docker-compose.yml` no longer contains a JWT secret or keys. It reads
  `SUPABASE_JWT_SECRET`, `SUPABASE_PUBLISHABLE_KEY` and `SUPABASE_SECRET_KEY`
  from the compose-root `.env`. Until all three belong to this install, the
  `supabase-guard` job stops the database, Auth and the data API from
  starting. Before upgrading, run `npm run setup:secrets`. If you replaced
  the demo secret by editing `docker-compose.yml` as an earlier version of
  this guide said, first copy that secret to `SUPABASE_JWT_SECRET` in `.env`
  (see "The bundled Supabase's JWT secret").
- The gateway's public listener (`GATEWAY_PORT`, default 54321) now binds
  `127.0.0.1` instead of every interface. A reverse proxy on the same host
  keeps working. If users open Auth's mailed links or the Google sign-in
  callback at `http://<host>:54321` directly, set
  `GATEWAY_BIND_ADDRESS=0.0.0.0` in the compose-root `.env`, after the step
  above.
- Outside production, the backend now also refuses the published demo keys
  when `FRONTEND_URL` or `API_PUBLIC_URL` is not a loopback address. The
  error is the same `<VARIABLE> is a published Supabase demo key`.
  Development on `localhost` and the Supabase CLI stack are unchanged.
- The gateway's public listener now serves only named Auth paths: the ones a
  browser opens itself (mailed links, the Google redirects, the SAML
  endpoints) and the admin API, which needs the service-role key. It answers
  `404` for the rest of `/auth/v1/`, including `/auth/v1/token`. Mike is
  unaffected: its backend uses the internal listener, and scripts that call
  the admin API at `SUPABASE_PUBLIC_URL` keep working. A tool of your own
  that signed users in, or read `/auth/v1/user`, `/settings` or `/health`,
  at `SUPABASE_PUBLIC_URL` must use the internal listener instead. `docker
  compose up -d` recreates the gateway to pick this up. See "Bundled Docker
  Compose Auth" under "Mailed codes and attempt limits".

A Compose install whose `S3_PUBLIC_ENDPOINT_URL` (formerly
`R2_PUBLIC_ENDPOINT_URL`) is not loopback must also
replace the object store's default credentials before upgrading: storage and
the backend now refuse RustFS's published default secret there. Run
`npm run setup:secrets` (or set `STORAGE_ACCESS_KEY` and `STORAGE_SECRET_KEY`
in the compose-root `.env`) and run `docker compose up -d`; see
"Object-storage CORS for direct uploads". Stored files are unaffected.
`S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` in an env file do not change
them under Compose.

Plan for these effects when replacing existing secrets; changing the
environment does not re-encrypt stored credentials:

- Changing `USER_API_KEYS_ENCRYPTION_SECRET` makes stored personal and
  organization provider credentials unreadable. Users must re-enter their
  personal API keys, and organization admins must replace their organization's
  saved provider credentials.
- When `MCP_CONNECTORS_ENCRYPTION_SECRET` is unset or empty, MCP connectors
  also use `USER_API_KEYS_ENCRYPTION_SECRET`. Rotating it then makes stored
  connector authentication configurations and OAuth tokens unreadable.
  Re-enter connector authentication credentials and reconnect OAuth connectors
  to authorize them again. A separately configured, unchanged
  `MCP_CONNECTORS_ENCRYPTION_SECRET` keeps those connector credentials usable.
- Changing `DOWNLOAD_SIGNING_SECRET` invalidates existing download links and
  blob capability URLs signed with the old secret, including persistent links
  in chat history. Request fresh download links from the application and
  replace any previously shared links; restarting does not re-sign old URLs.

### Upgrade order and rollback

For the SQL/backend/web/Word performance changes in PR #749, upgrade an
existing installation in this order:

1. Back up the database and retain the currently deployed image tags or Git
   commit. Let active assistant turns finish before restarting their backend;
   their resumable stream buffers live in that process.
2. Apply the new checkout's pending migrations with `migrate.sh up` above,
   then run `migrate.sh status` and require no pending files. Do not substitute
   `schema.sql` for this upgrade. The new project-directory search requires
   `search_project_directory`, and paginated participation requires the new
   `get_projects_overview` argument. Starting the new backend before these
   migrations makes those requests fail.
3. Reload the PostgREST schema cache after the migrations (`notify pgrst,
   'reload schema';` in SQL), run the skill sync release job described
   below, and deploy the backend and any separate workers.
4. Deploy the frontend and Word add-in. Check project-directory search,
   document conversion completion, and reopening an existing Word chat.

Compose's `db-init` and `skill-sync` dependencies perform the database and
catalog steps before starting the backend. Manual or independently hosted
components need the same ordering. A new frontend can poll an older backend
using individual document reads when its batch endpoint is unavailable.
Older API clients can still request `/projects?include=documents` without
pagination; new clients should send `limit` and `offset` explicitly.

The migrations in this release retain the previous backend's project RPC
call shapes. A backend rollback leaves the migration ledger and schema in
place; do not delete ledger rows or replay old migrations to undo an
application deployment. Validate a rollback against a copy of the database
before using it on a deployment that has accepted new writes.

Word's released device-only database remains at IndexedDB version 4, so an
older pane can still save an answer after another pane loads the new code.
Existing v4 databases retain their history-listing path; fresh v4 databases
include the optional recency index. PR preview builds used version 5: the
new add-in can read those databases in place, but a rollback to a released
v4-only bundle cannot. Keep a compatible add-in build for those devices.
Do not clear browser/add-in storage to resolve a version error: device-only
chats have no durable server copy.

### Playbook review publication upgrade

`20261107_01_playbook_review_publication.sql` adds atomic publication of a
review's document version, tracked edits and saved findings. Before deploying
its backend, stop accepting new playbook reviews and let old in-flight reviews
finish. Apply the migration, reload the PostgREST schema cache, and replace
**all** API and worker processes before accepting reviews again. The old
publisher bypasses the new transaction, so a mixed-version rolling deployment
does not provide this guarantee. Backend rollback restores that older behavior.

The migration does not reconstruct edits orphaned by an older interrupted
review: those versions lack the provenance needed to recover the exact findings.
An upload the database answered as unpublished is deleted; one whose
publication outcome is unknown (a lost response or timeout) is kept and may
remain an unreferenced object. Never remove an object merely because a review
row is missing after a timeout: history can be deleted after a successful
publication while its document version stays.

### Workflows renamed to skills

`20261210_02_rename_workflows_to_skills.sql` renames the workflow tables,
columns and functions to their skill names (`workflows` becomes `skills`,
`workflow_id` becomes `skill_id`, and so on) and converts the stored values
that used the old name. The backend before this release cannot find its tables
once the migration has run, and the backend from this release cannot find them
before it, so this upgrade is not a rolling one: stop the API and worker
processes, apply the migration, reload the PostgREST schema cache, then start
the new backend, frontend and Word add-in together. A backend rollback needs a
database restore; take the backup first.

The migration rewrites saved answers that applied a workflow, so on a large
`chat_messages` table it runs for as long as one pass over that table takes.

What changes for an operator:

- The API paths are `/skills` and `/skill-addons`. The web app redirects
  `/workflows` pages to `/skills`.
- The release job is `npm run sync:skills`, and the Compose service is
  `skill-sync`. `npm run sync:workflows` still runs the same job.
- `WORKFLOW_CONTRIBUTIONS_ENABLED` and
  `NEXT_PUBLIC_WORKFLOW_CONTRIBUTIONS_ENABLED` are now
  `SKILL_CONTRIBUTIONS_ENABLED` and `NEXT_PUBLIC_SKILL_CONTRIBUTIONS_ENABLED`.
  The old names are read when the new ones are unset.
- The catalog repository is now
  [`Open-Legal-Products/mike-skills`](https://github.com/Open-Legal-Products/mike-skills);
  it was named `mike-workflows`. A deployment that names
  `Open-Legal-Products/mike-workflows` in its settings should change the
  value: the earlier name resolves only while GitHub redirects it. The folders
  inside the repository (`assistant-workflows/`, `tabular-review-workflows/`)
  keep their names.
- `MIKE_WORKFLOWS_REPOSITORY`, `MIKE_WORKFLOWS_REF` and
  `MIKE_WORKFLOWS_GITHUB_TOKEN` are now `MIKE_SKILLS_REPOSITORY`,
  `MIKE_SKILLS_REF` and `MIKE_SKILLS_GITHUB_TOKEN`. The old names are read
  when the new ones are unset. A new name that is set wins, so a pinned
  `MIKE_WORKFLOWS_REF` stops applying once `MIKE_SKILLS_REF` is set.
- Object-storage keys under `workflow-references/` and `mike-workflows/` are
  unchanged.

### Adopting the ledger on an older deployment

Deployments upgraded before `20261009_03_schema_migrations.sql` have no
ledger yet, and the runner refuses to guess what they contain. Run `baseline`
once with the last migration you applied, taken from your deployment records,
then apply the rest:

```bash
backend/scripts/migrate.sh baseline <last applied file>.sql
backend/scripts/migrate.sh up
```

`baseline` creates the ledger table if needed and records that file and every
file that sorts before it as applied, without running them. Choose the file
carefully: a migration recorded but never applied is skipped from then on.
Migrations are written for an expected starting schema, so do not try to
reach the same result by replaying the whole directory: a successful fresh
install from `schema.sql` is not evidence that an older database has
completed every upgrade step. The repository's schema-drift CI checks that a
pinned historical baseline, upgraded with `migrate.sh`, converges with a
fresh install.

Docker Compose needs none of this: its `db-init` service runs
`migrate.sh up` on every start, and adopts a volume created before the ledger
automatically on its first start.

If `baseline` was given a file that the database had not actually reached,
the files in between are recorded but were never run, and nothing reports it
until a later migration needs what they created. A migration that depends on
an earlier one in that way checks for it first and stops with the name of
the missing file, before changing anything:

```text
ERROR:  This database is missing objects from 20260917_02_memory_followup.sql
HINT:   Apply that file by hand ..., then run `migrate.sh up` again
```

Apply the named file with `psql` as the hint shows, then run
`migrate.sh up` again. To look for other gaps of the same kind, compare the
output of `backend/scripts/schema-fingerprint.sql` on the deployment with the
same script run against a database freshly installed from `schema.sql` at the
same commit; any line that differs is an object the deployment is missing or
has in an older form.

### After the organization-access upgrade: `tabular_review_legacy_shares`

`20260904_02_migrate_legacy_sharing.sql` converts the old roleless
`shared_with` arrays into real access grants. One shape has nowhere to go: a
tabular review that lives INSIDE a project now inherits access from that
project, so a share on the review alone cannot be reproduced without handing
the recipient the whole matter. That migration dropped
`tabular_reviews.shared_with` without recording those recipients.

`20260917_01_organization_access_followup.sql` creates
`public.tabular_review_legacy_shares` as the place those `(review, project,
email)` triples belong, and backfills it only if the `shared_with` column
still exists when it runs. On a deployment that already applied
`20260904_02` the column is gone, so the table lands EMPTY: the recipients
are recoverable only from a pre-upgrade backup. To recover them, restore the
old `shared_with` values into a scratch column named `shared_with` on
`tabular_reviews`, re-run `20260917_01` (it is safe to re-run), then drop the
scratch column. Fresh installs create the table empty and nothing writes it
at runtime. The table carries no foreign keys, so the record survives the
review or project being deleted. It is `service_role`-only; read it with the
service key:

```sql
select l.email, l.project_id, l.tabular_review_id, l.archived_at
from public.tabular_review_legacy_shares l
order by l.archived_at desc;
```

Each row is a person who could see that review before the upgrade and cannot
now. For each one, decide deliberately: grant them access to the project (or
add them to the organization) if they should still have it, and otherwise do
nothing. The table is a record, not a queue — nothing reads it, and rows may
be deleted once every recipient has been dealt with.

Apply the skill catalog migration before deploying the matching backend
release, then run the dedicated ingestion job from the built backend artifact:

```bash
cd backend
npm run sync:skills
```

The job resolves `MIKE_SKILLS_REF`, downloads and validates the raw
`Open-Legal-Products/mike-skills` archive, uploads reference assets to the
configured S3-compatible storage, and transactionally replaces the active
`mike_skills` catalog. Temporary archive and JSON files are deleted when the
job exits. Run this as a release job before directing traffic to the new
backend; backend startup itself only reads the database. Docker Compose runs
this sequence automatically for local/self-hosted deployments.

The commit lookup uses GitHub's REST API, which allows 60 anonymous requests
an hour per source address. Set `MIKE_SKILLS_GITHUB_TOKEN` (a token with no
scopes is enough) when the job reports that the limit is exhausted. If GitHub
refuses, cannot be reached, or cuts a response off after answering, and
`mike_skills` already holds active skills, the job keeps them, logs a
warning and exits 0, so the backend starts on the previous catalog. On a first
install, with no active skills, the job still fails.

## Document parsing resources

Indexing, chat reads, tabular sources, and legacy text precomputation share one
parser process per calling thread. It stays warm between files and recycles
after 200 files or 60 seconds idle, matching #721's worker reuse. Failures and
timeouts also retire it. On POSIX, retirement kills the process group, including
LibreOffice descendants, and removes its temporary directory.

Background jobs share one source-loading slot and wait at most 60 seconds total
for admission and parsing capacity; longer waits defer to Postgres for 30 seconds
without spending retries. Parsing is capped at five minutes, below the ten-minute
claim lease. Inline indexing waits for capacity when the queue runner is disabled.
Interactive requests can download three sources concurrently, matching tabular
row concurrency, and take priority over queued background parses. Background I/O
does not occupy the parser or the interactive admission queue (eight waiters).
Only parsing is serial; its deadline starts when parsing starts, as in #721.
Source downloads from S3-compatible storage abort after
`STORAGE_DOWNLOAD_TIMEOUT_MS` (default 120000), so a stalled read releases its
admission slot instead of holding it indefinitely.
Generic job concurrency does not create more parser slots.

Linux requires `prlimit` (util-linux), installed by Docker and Nixpacks. Missing
`prlimit` fails extraction; the backend and worker log a warning at startup when
it is not on `PATH`. Defaults:

| Limit | Setting |
| --- | --- |
| Parser time | `EXTRACTION_TIMEOUT_MS=180000`, capped at 300000 |
| Writable data, including native buffers | `EXTRACTION_MAX_MEMORY_MB=1024` MiB |
| Virtual address space | Data budget + 1024 MiB for runtime reservations |
| Source / returned text | 150 MiB / 16 MiB |

The JS heap keeps the configured memory budget (1024 MiB by default); glibc uses two malloc arenas to
avoid excessive virtual reservations. OS limits apply **per process**, including
conversion children, not to their aggregate usage. Set container/cgroup limits
for the whole service. macOS/Windows retain heap, input/output and time bounds,
but lack the Linux OS-memory guarantee. Decompression is covered by parser
memory/time limits; there is no separate ZIP preflight.

The deadline covers parsing, not storage/database I/O. No new migration is
needed beyond #721's `20261027_01_document_text_failed_jobs.sql`.
`EXTRACTION_ISOLATION=off` bypasses subprocess protection for tests/emergencies.

### The parser's own user

The parser runs files from users, the web and Google Drive through PDF,
Office and LibreOffice code. Its environment is emptied, but on Linux a process can read
the environment of any process running as the same user from
`/proc/<pid>/environ`, so a parser running as the backend's user could read
the backend's secrets. `EXTRACTION_USER_ID` names the numeric user (and group)
id the parser runs as instead; it can write only to its scratch directory.

| Deployment | What to do |
| --- | --- |
| Backend Docker image (Cloudflare, Compose, Vercel) | Nothing, if the runtime allows what is listed below. The image runs the backend as `mike-backend` (10002), creates `mike-parser` (10001), sets `EXTRACTION_USER_ID=10001`, and starts the parser and LibreOffice as that user through a small setuid helper (`MIKE_PARSER_HELPER`). |
| Your own image or a Linux host, backend as root | Create an unprivileged user and group with the same id, and set `EXTRACTION_USER_ID` to it. |
| Backend not running as root, outside the image | Leave it unset: only root can start a process as another user, so text extraction, DOCX uploads and Office conversion fail when it is set. The parser then shares the backend's user and can read its environment; to close that, use the image or run the backend as root with a parser user. |

The backend image's helper (`backend/office/as-parser.c`, installed at
`/usr/local/libexec/mike-as-parser`, owned by root and runnable only by
`mike-backend`'s group) becomes `mike-parser` before it does anything the
backend asks: start the parser, start LibreOffice inside the jail described
below, or stop or clean up after them. Its program paths are fixed and it
passes on only a fixed list of environment variables. The backend cannot
signal the parser or LibreOffice itself, and they cannot read or signal the
backend. For it to work, the container runtime must allow:

- setuid: no `--security-opt no-new-privileges`, no Compose
  `security_opt: [no-new-privileges:true]`, no Kubernetes
  `allowPrivilegeEscalation: false`, and no `nosuid` mount of the image's
  filesystem;
- the `CAP_SETUID`, `CAP_SETGID` and `CAP_SYS_CHROOT` capabilities, which
  Docker grants by default;
- the image's user `10002` (or `mike-backend`) with no explicit group:
  `10002:10002` drops the `mike-parser` group the backend needs to share each
  conversion's workspace. On Kubernetes, if the image's groups are not
  applied, add `10001` to `supplementalGroups`.

When the runtime does not allow it, the backend never falls back to running
the parser or LibreOffice as its own user: text extraction and Office
conversion fail as unavailable.

The backend and worker log a warning at startup when the parser would run as
root, when `EXTRACTION_USER_ID` is not a numeric id other than 0, when it is
set but the backend can neither switch to it nor use the image's helper, when
the helper cannot switch users or enter the jail (with the helper's reason),
when the backend runs as the parser user, and when the image is run as root.

To check a running container: `docker exec <backend> id` shows uid 10002 and
group 10001, and `docker exec <backend> /usr/local/libexec/mike-as-parser
check` prints `10001`.

LibreOffice conversions follow the same rule wherever they start (upload
processing, previews, copied versions). Only legacy `.doc` and `.ppt` files
are converted: `.docx` and `.pptx` are rendered in the browser from their own
bytes, so neither an upload nor a generated file of those types reaches
LibreOffice. `soffice` gets an environment built
from a short allowlist with no application variable in it, runs as the parser
user, uses a throwaway profile that refuses linked content, macros and
HTTP(S), and works in a scratch directory that is removed afterwards. The
workspace stays the backend's: it is shared with the parser user's group only,
its directories are sticky so LibreOffice cannot replace what the backend
made, and the converted file is read only if it is a regular file of its own,
never through a link. The backend reads what a file is from its bytes and
names the importer; a file that is not Word, PowerPoint or RTF is not given to
LibreOffice, so it is stored without a PDF rendition. Word and PowerPoint
files of every generation back to Word 2 and PowerPoint 4 are recognised. A
web page, plain text, Word 2003 XML or OpenDocument file saved under a `.doc`
or `.ppt` name is not, and gets no rendition.

A document can still make LibreOffice open a local file, so the backend image
also confines it. The image builds `/opt/mike-soffice-jail`, a directory
holding hard links to the system files LibreOffice needs and nothing of the
application's; each conversion runs under `chroot` in it, with its scratch
directory in the jail's `/var/tmp`. The image's helper always uses that jail.
`SOFFICE_JAIL_DIR` (set by the image to the same directory) names the jail
for a backend that runs as root instead.
Inside, there is no `/proc`, no application directory, no mounted secret, and
no way to list other conversions' scratch directories. With a jail, legacy
`.doc` and `.ppt` files are converted by the backend and their PDF is read by
the parser, because the parser's user cannot use `chroot`.

| Deployment | LibreOffice is confined |
| --- | --- |
| Backend Docker image, as shipped | Yes. Without `CAP_SYS_CHROOT` (or setuid), a warning is logged at startup and Office conversion fails as unavailable; LibreOffice never runs unconfined. In an image built without `mknod` (Vercel, a rootless builder), the helper makes the jail's `/dev/null` and `/dev/urandom` itself, which needs `CAP_MKNOD`; without it the same warning names the reason. |
| Backend Docker image, run as root (`user: "0"`) | Yes, if the host permits `chroot`. If it does not, the backend logs a warning that starts with `[convert]` on the first conversion and Office conversion fails as unavailable; LibreOffice never runs outside the jail. The same happens if the jail's scratch directory is not writable or a program is missing from it. |
| Backend Docker image built without `mknod` (Vercel, a rootless builder), run as root | The build cannot make the jail's `/dev/null` and `/dev/urandom`, so the backend makes them on its first conversion. That needs `CAP_MKNOD` (Docker grants it by default) and a writable jail; without them it logs a warning that names the missing node and Office conversion fails as unavailable. |
| Your own image or host | No, unless you build a jail the same way (`backend/Dockerfile`) and set `SOFFICE_JAIL_DIR`. |

### Office conversion in the backend image

The image ships LibreOffice from Debian 13 and refuses to build with a
version older than the first fix for CVE-2026-63278.

Every conversion, in the jail or not, also starts through a launcher
(`backend/office/launcher.c`) that applies kernel limits before LibreOffice
runs. In the image as shipped, the helper enters the jail, becomes the
parser user for good and only then starts the jail's copy of the launcher,
so the same LibreOffice process is in the jail, runs as the parser user and
is under the launcher's limits; the helper's copy cannot be turned off. A
backend run as root starts the launcher through `chroot`. It requires an unprivileged converter, Linux Landlock ABI 3 or later,
and permission to install a seccomp filter. Check the container host as well
as the image. The launcher refuses to convert if it cannot apply the policy,
and the conversion is reported as unavailable; uploads can still be stored
without a PDF preview.

The image sets `MIKE_OFFICE_LAUNCHER` for the API, worker and parser. Leave
that setting and `TMPDIR=/var/tmp` intact. Each conversion works in a private
directory and can read only its runtime libraries, fonts and configuration.
LibreOffice can create and remove its local IPC socket in `/tmp`. Keep
document storage outside that directory. The launcher denies network socket
creation. Standalone installations using `SOFFICE_BINARY_PATH` do not get
the image's Linux policy.

Run the smoke test from the repository root on the target runtime before
rolling out a new image. It exercises all three conversion paths with
synthetic input, and checks that files a presentation links to stay out of
the converted output. Run it as the image's user, and as root too if you
keep `user: "0"` as your rollback.

```sh
docker run --rm -i --network none --entrypoint node mike-backend - < scripts/test-office-conversion.cjs
docker run --rm -i --network none --user 0 --entrypoint node mike-backend - < scripts/test-office-conversion.cjs
```

## Environment

Copy the maintained examples:

```bash
cp backend/.env.example backend/.env
cp frontend/.env.local.example frontend/.env.local
```

Edit both files with the credentials and URLs for your deployment. At runtime,
the frontend server needs only `API_BASE_URL`; browsers call the same-origin
`/api` gateway and receive no Supabase URL, key, or session token. The variable
is not needed while building the frontend.

Use:

- `NODE_ENV=production` so startup enforces HTTPS and secure-cookie invariants
  (the backend Docker image sets this by default; see
  [Running the backend image](#running-the-backend-image));
- for a deployment on plain Postgres, `AUTH_DRIVER=builtin` and the settings in
  [Plain Postgres](plain-postgres.md#built-in-sign-in);
- for one on Supabase, `AUTH_DRIVER=supabase`, the project URL for `SUPABASE_URL`, the
  anon/publishable key for `SUPABASE_PUBLISHABLE_KEY` and the service-role key for
  `SUPABASE_SECRET_KEY`; and
- the internal Mike backend origin for frontend `API_BASE_URL`.

Set backend `API_PUBLIC_URL` to the browser-reachable frontend gateway, including
its `/api` prefix (for example, `https://app.example.com/api`). OAuth providers,
including MCP connectors, must return through that public gateway; never use an
internal container hostname such as `http://backend:3001` for callbacks.

Never expose Supabase session tokens, the service-role key, model-provider
keys, or storage secrets in frontend JavaScript.

Production web auth cookies are `Secure`, `HttpOnly`, `SameSite=Lax`, path `/`,
and use the `__Host-` prefix. Word task-pane cookies additionally use
`SameSite=None` and `Partitioned` so an HTTPS pane embedded in Word on the web
can authenticate without exposing tokens to JavaScript. The add-in serves and
proxies `/api` from one origin; the backend still validates the original
`Origin` header. Terminate TLS at both public origins, and set `FRONTEND_URL`
plus `WORD_ADDIN_URL` to their exact values.

When `WORD_ADDIN_URL` is configured, also set a dedicated, high-entropy
`AUTH_HANDOFF_ENCRYPTION_SECRET`. Google OAuth transfers from its Office dialog
to the task pane using a request-bound, encrypted, single-use database ticket
that expires after two minutes. Apply
`20260825_01_auth_handoff_tickets.sql` before enabling this flow.

The first deployment intentionally signs out sessions created by older builds:
the web app deletes legacy Supabase local/session-storage entries and the Word
add-in deletes legacy OfficeRuntime access/refresh tokens. Users authenticate
once to establish the new cookie; tokens are not copied through JavaScript.

### Secrets by role

The API, the background worker, the skill sync and the deployment's setup
steps run from one image. Each is started with only the secrets it reads.
`backend/src/lib/roleSecrets.ts` is the list; a test fails when it and the
source disagree.

| Role | What runs | Secrets it holds |
| --- | --- | --- |
| `api` | `node dist/index.js` | Supabase keys, `MIKE_DATABASE_URL`, storage, Redis, model-provider and search keys, OAuth client secrets, the signing and encryption secrets, `AUTH_HANDOFF_ENCRYPTION_SECRET`, `AUTH_SESSION_SECRET`, `SMTP_PASSWORD`, `MIKE_AUTH_DATABASE_URL`, `MIKE_ACCOUNTS_DATABASE_URL` |
| `worker` | `node dist/worker.js`, or a thread of the API | The same, without `SUPABASE_PUBLISHABLE_KEY`, `AUTH_HANDOFF_ENCRYPTION_SECRET`, `AUTH_SESSION_SECRET`, `SMTP_PASSWORD` and `MIKE_AUTH_DATABASE_URL`: a job never authenticates a browser, nor mails a link that does |
| `skill-sync` | `npm run sync:skills` | `SUPABASE_SECRET_KEY`, `MIKE_DATABASE_URL`, storage, `DOWNLOAD_SIGNING_SECRET`, `MIKE_SKILLS_GITHUB_TOKEN` |
| `storage-cors` | `docker/storage-cors.mjs` | None |
| `storage-broker` | `node dist/storageBroker.js` | Storage, `DOWNLOAD_SIGNING_SECRET`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_GATE_SECRET`; no database secret key |
| `sign-in` | `node dist/signIn.js`, only in the arrangement under [Sign-in as its own process](#sign-in-as-its-own-process) | `MIKE_AUTH_DATABASE_URL`, `MIKE_ACCOUNTS_DATABASE_URL`, `MIKE_USER_DATABASE_URL`, `AUTH_SESSION_SECRET`, `USER_API_KEYS_ENCRYPTION_SECRET`, `AUTH_HANDOFF_ENCRYPTION_SECRET`, `GOOGLE_SIGN_IN_OAUTH_CLIENT_SECRET`, `SMTP_PASSWORD`, Redis; no login to Mike's data, no storage or model key. The API beside it is started without the first two, the session secret, the handoff secret and the Google client secret |
| `bootstrap` | `scripts/migrate.sh`, `scripts/compose-db-roles.sh`, first-account setup, `npm run auth:admin` | `DATABASE_URL` (and `PGPASSWORD`, when the URL has no password), Compose's five `MIKE_DB_` passwords, and the Supabase keys |

No serving process holds `DATABASE_URL`, `MIKE_ADMIN_PASSWORD` or the skill
catalog's GitHub token, and no setup step holds a model-provider key.

Two things enforce this:

- `backend/scripts/run-role.sh <role> <command>` starts the command without
  the secrets the role is not granted. The image's default command, the
  Compose services and `scripts/vercel-start.sh` all use it. Start your own
  processes the same way, for example
  `bash scripts/run-role.sh worker node dist/worker.js`. `serving` stands for
  `api`, or `api,worker` unless `WORKERS_MODE=none`.
- Each process also removes them from its own environment as it starts, which
  covers an install that keeps everything in `backend/.env`.

With the default `WORKERS_MODE=thread`, the worker threads share the API's
process, so that process holds both roles' secrets. Each thread's own
environment still has only the worker's. To keep the API's sign-in secrets
out of the process that runs jobs, run the worker separately
([Background jobs and Redis](#background-jobs-and-redis)).

The API and the worker keep variables this list does not name, because a
model configuration may name any variable as its key
(`MIKE_MODEL_CONFIG_JSON`). The exception is `SUPABASE_TEST_*`, which the test
suites use and no role keeps: one of them is the schema owner's connection. The
other roles drop any unlisted variable whose
name looks like a secret (`*_KEY`, `*_SECRET`, `*_TOKEN`, `*_PASSWORD`,
database URLs).

A worker or skill sync that is missing a secret it needs stops at startup and
names the variable, as the API already did. A secret meant for another role
is ignored, set or not.

### Acting as the signed-in user (`DB_ACCESS_MODE=user`)

By default the backend reaches the database with `SUPABASE_SECRET_KEY`, a
key the database's access rules do not apply to. Whoever copies the API
process's environment can then read every table over the Supabase Data API.

With `DB_ACCESS_MODE=user` the API makes each request as the user who sent
it: it forwards that user's own session token, and the database's row-level
security policies and guarded functions decide what the request may read or
change. The secret key is then used only by the background worker and the
deployment's setup steps.

The mode works on both database drivers and with both sign-ins. What the
API presents is always the user's own credential, and it is always the
database that checks it:

- **Through Supabase** (`DB_DRIVER=supabase`), the request goes to the Data
  API carrying the token Supabase Auth signed. The database verifies it and
  looks up its session before it applies any rule.
- **On the direct connection** (`DB_DRIVER=postgres`), every statement of a
  request runs in a transaction that first hands the database that
  credential: [on plain Postgres](#on-plain-postgres-db_driverpostgres),
  below.

#### Turning it on

The mode is off unless you turn it on. Each list below is the whole of it for
one kind of install; what the steps do, and every setting that changes them, is
in the sections after.

**Docker Compose** (plain Postgres with the built-in sign-in, which is what a
new install is):

1. Add `MIKE_USER_MODE=1` to the root `.env`.
2. Run `docker compose up -d`.

Compose then creates the login requests act on, registers the session secret
with the database, and starts sign-in, the worker and the storage broker in
containers of their own, so that the backend's holds no login that reads past
row-level security, nothing that begins a session and no key to the stored
files. Removing the line, or writing `MIKE_USER_MODE=0`, and running
`docker compose up -d` again turns it off; accounts, sessions, data and files
stay as they are either way. The value is `1` or `0` and nothing else: with
any other, such as `true`, every `docker compose` command stops with
`docker/MIKE_USER_MODE-is-1-or-0/true.yml` named as a file it cannot read,
before it starts, stops or replaces a container. An
install whose `.env` was made before this release has no
`MIKE_DB_USER_PASSWORD`: run `npm run setup:secrets` once first, which adds it
and changes nothing else. An
[install from before plain Postgres](plain-postgres.md#installs-from-before),
which still runs the bundled Supabase, is refused with the reason. For that
kind add `DB_ACCESS_MODE=user` to the root `.env` instead, run
`npm run setup:secrets`, which makes `SUPABASE_GATE_SECRET` there, and
`docker compose up -d`, where `db-init` registers it.

**Plain Postgres without Compose**, with the built-in sign-in:

1. Set `DB_ACCESS_MODE=user` in `backend/.env`.
2. Run `DATABASE_URL=<the owner's connection> bash scripts/user-mode-setup.sh`.
3. Restart the backend.

The script creates the login (`mike_user`), writes `MIKE_USER_DATABASE_URL`
to the file and registers `AUTH_SESSION_SECRET` with the database, and prints
each thing it did. With Supabase Auth on the direct connection it cannot
create the login, because the file does not hold GoTrue's password: create it
with the prelude ([step 1 below](#on-plain-postgres-db_driverpostgres)), set
`MIKE_USER_DATABASE_URL`, and give the script `SUPABASE_JWT_SECRET` in the
shell beside `DATABASE_URL`.

**Supabase** (the Data API):

1. Set `DB_ACCESS_MODE=user` in `backend/.env`.
2. Run `DATABASE_URL=<the owner's connection> bash scripts/user-mode-setup.sh`.
3. Restart the backend.

The script makes `SUPABASE_GATE_SECRET` in the file if it has none and
registers it with the database. Where the backend's settings are not a file
(a hosting platform's variables), set `SUPABASE_GATE_SECRET` there yourself
(`openssl rand -hex 32`) and run `backend/scripts/migrate.sh gate` with it.

All three need this release's migrations applied first, which starting the
release does for Compose and `backend/scripts/migrate.sh up` does otherwise.
Run the script again whenever a value it registers changes; it is safe to
repeat.

| Before this arrangement | Settings to write | Commands to run |
| --- | --- | --- |
| Docker Compose | 5, one of them a password to generate by hand | 2 |
| Plain Postgres without Compose | 2, one of them a password to generate by hand | 2, the prelude with every login's password among them |
| Supabase | 2, one of them a secret to generate by hand | 2 |

Each is now one setting and one command.

Every setting the mode reads beyond that has a default, and none has to be
set:

| Setting | Default | Set it when |
| --- | --- | --- |
| `DB_ACCESS_MODE` | `service` | `user` turns the mode on. Compose sets it from `MIKE_USER_MODE` |
| `MIKE_USER_MODE` | Off: no such line, empty or `0` | Compose only. `1` turns the mode on; any other value is refused |
| `SUPABASE_GATE_SECRET` | Made by `user-mode-setup.sh` | Through Supabase only. At least 32 characters and no other secret's value |
| `MIKE_USER_DATABASE_URL` | Written by `user-mode-setup.sh`, or by Compose from `MIKE_DB_USER_PASSWORD` | On the direct connection only |
| `MIKE_DB_USER_PASSWORD` | Made by `npm run setup:secrets` | Compose only. Not used until `MIKE_USER_MODE=1` |
| `MIKE_DB_USER_CONNECTION_LIMIT` (Compose), `MIKE_USER_CONNECTION_LIMIT` (the script) | 60 | You run more processes on the login, or larger pools, than three of ten connections |
| `AUTH_SESSION_MAX_DAYS` | 30 | Sessions of the built-in sign-in should end sooner or later than that. Registered with the database by the same command as the secret |
| `WORKERS_MODE` | `thread`; `none` with `MIKE_USER_MODE=1` | `none` takes the worker, and with it every login that bypasses row-level security, out of the API process. Then start `dist/worker.js` yourself |
| `SIGN_IN_URL` | Unset: the API signs people in | [Sign-in as its own process](#sign-in-as-its-own-process). Compose sets it |
| `SIGN_IN_HOST`, `SIGN_IN_PORT` | `127.0.0.1`, `3003` | The sign-in process listens elsewhere |
| `STORAGE_BROKER_URL` | Unset: the API holds the bucket's keys | [Object storage through the storage broker](#object-storage-through-the-storage-broker). Compose sets it |
| `STORAGE_BROKER_HOST`, `STORAGE_BROKER_PORT` | `127.0.0.1`, `3002` | The broker listens elsewhere |

A combination that cannot work is refused when the process starts, with the
setting's name and what to change.

The API, sign-in and the storage broker are three processes because each
exists to keep something out of the API's memory, and a process cannot keep a
value from itself. On plain Postgres the API is trusted with nothing: what it
may read is decided by the database from the caller's own token. Sign-in holds
the login and the secret that begin a session for any account, and the broker
holds the keys that open any stored file. Merged into the API, or into each
other and then reachable through one fault, those values would again sit
where a single flaw in request handling reaches them, which is the exposure
the mode removes. The worker is the fourth for the same reason: its login
bypasses row-level security. An install that does not need that separation
leaves `SIGN_IN_URL`, `STORAGE_BROKER_URL` and `WORKERS_MODE` alone and runs
one process.

#### Through Supabase

What the API holds instead of the secret key:

- `SUPABASE_PUBLISHABLE_KEY`, as before.
- `SUPABASE_GATE_SECRET`, at least 32 characters, distinct from every other
  secret: the API refuses to start with one that is also, say,
  `DOWNLOAD_SIGNING_SECRET`. It proves a request came through the backend and opens nothing by
  itself: the database refuses any Data API request that does not carry it,
  refuses anonymous requests whether or not they carry it, and with it a
  request still has only its user's access.

What turning it on consists of (`scripts/user-mode-setup.sh` does step 2 and
tells you step 3):

1. Apply the pending migrations, `20261229_11` to `20261229_24` (a fresh
   `schema.sql` includes them). They do not change how the backend behaves
   in the default mode; [what they do change](#what-the-migrations-change-with-the-mode-off)
   is below.
2. Generate a gate secret (`openssl rand -hex 32`) and register it with the
   database. Only its SHA-256 is stored:

   ```bash
   DATABASE_URL=... SUPABASE_GATE_SECRET=... backend/scripts/migrate.sh gate
   ```

   `migrate.sh up` also registers it when the variable is set. To replace a
   secret, register the new one, deploy it, then run the command with
   `GATE_ROTATE=1`, which removes every other registered secret.

   The API cannot check this when it starts: the gate is asked with a
   signed-in user's token, and a process has none until somebody signs in.
   With a secret the database was not told, the API starts, signing in
   works, and every signed-in request is answered 503. The API then logs
   and reports `the database refused SUPABASE_GATE_SECRET: register it with
   scripts/migrate.sh gate`, at the first such request and again at most
   every 15 minutes with how many were refused in between.
3. Set `DB_ACCESS_MODE=user` and `SUPABASE_GATE_SECRET` for the API.
4. Keep the job queue on (`DB_JOBS_ENABLED`, the default). Background work
   touches rows and files no user may write, so it has to run in a worker;
   the API refuses to start in this mode with the queue off.

#### On plain Postgres (`DB_DRIVER=postgres`)

The direct connection is a database login, and the backend's own, `mike_app`,
bypasses row-level security. In this mode a request does not use it. It
uses a second login, `mike_user`, which bypasses nothing and holds nothing:
it is a member of `authenticated`, the role the policies are written for,
does not inherit even that role's rights until it takes the role on, and
cannot become any other.

Every statement of a request is sent as one transaction:

```sql
begin;
set local role authenticated;
select authz.begin_request('session', '<the caller's credential>', 'GET', '/projects');
-- the statement
commit;
```

`authz.begin_request` is where the database learns whose request it is, and
it does not take the API's word for it. It looks the credential up:

| Sign-in | The credential | What the database checks |
| --- | --- | --- |
| Built-in (`AUTH_DRIVER=builtin`) | The session's token, as the browser holds it | The database seals it with `AUTH_SESSION_SECRET`, which its owner registered with it, and looks for the result in `auth.sessions`: the row exists and has not expired. Signing out, or an administrator ending the session, ends it for the next statement |
| Supabase Auth | The access token | Its HS256 signature, against a signing secret registered with the database; its expiry and role; and that its session still exists in `auth.sessions` and is not past `not_after` |

Only then does it note the user for the rest of the transaction, and the
same sign-in rules run that the request gate runs through Supabase (a
second factor still owed, an account being deleted). The policies and the
guarded functions are the ones Supabase installs use; they read the user
from that note.

What the table holds is not what the database accepts. `auth.sessions`
keeps a token sealed (an HMAC under `AUTH_SESSION_SECRET`), and
`begin_request` is handed the token itself and seals it with a copy of that
secret in a table only the schema's owner reads. A value read out of
`auth.sessions`, by a login that reaches it or from a backup, opens nothing.

The method and path a statement is announced with are the backend's words,
not PostgREST's, so the database does not let them buy anything. The rules
spare a session that still owes its second factor a few things: reading its
own profile, and the calls that report the rules or end the session. For a
session that owes a rule, `begin_request` leaves a note that is good for
the one thing it named and nothing else: every other policy and function
refuses it with the rule's own name (`mfa_verification_required`,
`account_deletion_pending`).

What `mike_user` cannot do, each of which
`backend/src/__tests__/integration/rlsUserLogin.supabase.test.ts` tries
against a real database:

- read a row of anybody's before a session has been looked up: a policy or
  function that asks who is there raises `42501`, `direct access to the
  database is not allowed`;
- say who it is by setting `request.jwt.claims`, as PostgREST would: a login
  like this one is not believed;
- write the note itself. Postgres has no setting that only some roles may
  set, so the note is signed, with a key in a table only the schema's owner
  reads, and names the connection and the transaction it was made in. One
  that is forged, altered, or copied into another transaction or connection
  is refused;
- read the key, the registered signing secrets, the registered session
  secret, or the sign-in's own tables;
- act as a session from what `auth.sessions` holds of it, without the token;
- get past the second factor an account asks for at sign-in, or a deletion
  under way, by saying its statement is one of those the rules spare;
- make anything, even a temporary table or function for the length of its
  connection, that a function acting as the owner could find in place of the
  real one;
- switch row-level security off, or become `service_role`, `mike_app` or the
  owner.

What turning it on consists of, on a database the migrations have been
applied to. `scripts/user-mode-setup.sh` does steps 1 to 3 (step 1 with the
built-in sign-in only), and Docker Compose does all five with
`MIKE_USER_MODE=1`:

1. Create the login. Run `backend/scripts/plain-postgres-prelude.sql` again
   as the owner, with `-v mike_user_password=...` beside the passwords it
   was given before. With Docker Compose, `db-roles` creates the login from
   `MIKE_DB_USER_PASSWORD` and Compose gives the
   backend its URL. The login may hold 60 connections at once, so that a
   copy of its URL cannot take every connection the server has. Each
   process that holds the URL (the API, the sign-in process, the storage
   broker) opens up to `MIKE_DATABASE_POOL_MAX` of them, ten unless set: if
   you run more of them, or larger pools, give the prelude
   `-v mike_user_connection_limit=...`, or set
   `MIKE_DB_USER_CONNECTION_LIMIT` for Compose. The API says once at
   startup if the login has no limit.
2. With Supabase Auth only, register the secret its tokens are signed with
   (GoTrue's `GOTRUE_JWT_SECRET`), which the database keeps to verify them:

   ```bash
   DATABASE_URL=... SUPABASE_JWT_SECRET=... backend/scripts/migrate.sh jwt-secret
   ```

   Do not skip it, and the API cannot check it at startup: only a token
   Supabase Auth has signed shows whether the database can verify one. A
   database that was not given the secret answers every token as it answers
   a session that has ended. Signing in then works and every request after
   it is answered 401 `session_expired`, so the browser goes back to the
   sign-in page. The API logs and reports `[auth/jwt-secret]`, naming this
   command, the first time the database refuses a session Supabase Auth had
   just accepted while it has accepted none since the process started (or
   five in a row later, as after GoTrue's secret was changed), and again at
   most every 15 minutes.

   To replace a secret, register the new one with `JWT_SECRET_KEEP_OTHERS=1`,
   change GoTrue, then run the command again without it. Tokens signed with
   an asymmetric key cannot be verified in the database: a project that
   signs with one uses the Supabase driver for this mode.
3. With the built-in sign-in only, register the secret sessions are sealed
   with, which the database keeps to find a session from its token:

   ```bash
   DATABASE_URL=... AUTH_SESSION_SECRET=... backend/scripts/migrate.sh session-secret
   ```

   Run it again whenever `AUTH_SESSION_SECRET` changes. Until it has been
   run every request is answered 500 and the API refuses to start, saying
   so. Nobody is signed out by it.

   The same command registers how old a session may get: give it
   `AUTH_SESSION_MAX_DAYS` if the backend has one (30 without). The
   database finds no session older than that, whatever a caller on the
   user's login asks for, and the process that signs people in refuses to
   start while its own number and the database's differ. Run the command
   again when the number changes.
4. Set `DB_ACCESS_MODE=user` and `MIKE_USER_DATABASE_URL`
   (`postgres://mike_user:...@host:5432/database`) for the API. There is no
   gate secret on this route: `SUPABASE_GATE_SECRET` is the Data API's.
5. Keep the job queue on, as above.

At startup the API checks the login the same way it checks `mike_app`
([What the backend checks at startup](plain-postgres.md#what-the-backend-checks-at-startup)):
that it is a member of `authenticated`, of nothing that bypasses row-level
security and not of `service_role`, that it may not make temporary objects,
that `authz.begin_request` is installed, and that it reaches the same
database as the other logins. With the built-in sign-in it also checks that
the session secret registered with the database is the one it holds.

Each statement costs three more round trips' worth of work in the database
(they are sent together, so not three more waits): the session is looked
up, the sign-in rules are checked and the note is signed, for every
statement, and row-level security then decides each row. That is about 0.5
to 0.7 ms a statement before the statement itself, and a request pays it for
every statement it issues, so a page that reads many things costs
proportionally more than one that reads a list.

Measured on one machine with the database beside the backend, as medians of
the API's own response time with the mode off and on:

| Setup | `GET /projects` (a list) | A project's page, its documents and directory |
| --- | --- | --- |
| Plain Postgres, built-in sign-in | 1.5 to 2 times | about 4.5 times: the project page 4.0 → 18.1 ms |
| Plain Postgres, Supabase Auth | 1.5 to 2 times | about 6 times for documents and the directory, about 8 for the project page: 3.9 → 30.8 ms. On a nearly empty project, 3.5 times: 3.1 → 10.8 ms |
| Supabase (the Data API) | 1.5 to 2 times | 1.5 to 2 times: 23.5 → 47.8 ms |

Through Supabase every statement is an HTTP request to the Data API with
the mode on or off, which costs more than the checks do; on the direct
connection the statements are so fast that the checks are most of what is
left. In absolute terms it is from a few milliseconds to about 25 a request,
and at these data sizes it could not be seen in the browser. With Supabase
Auth the database also verifies the token's signature for each statement,
which the built-in sign-in's session lookup does not need; measured alone
that is under 0.1 ms a statement. Measure your own workload before turning
the mode on for many users.

#### What the migrations change with the mode off

The backend behaves the same after the migrations as before them while
`DB_ACCESS_MODE` is unset, on every driver. What changes is who else the
Data API answers, and only where there is one:

- **Supabase (a hosted project, the Supabase CLI stack, self-hosted
  Supabase) and Compose installs from before that still run the bundled
  Supabase.** Upgrading closes nothing that was open and opens nothing that
  was closed. The Data API already refused everybody but the secret key:
  every table and function of Mike's is revoked from the publishable key's
  two roles. It still does:

  | Who asks, with the publishable key | Before | After |
  | --- | --- | --- |
  | Nobody (`anon`): `GET /rest/v1/` | 200, the API's description | The same |
  | Nobody: a table or a function | 401, `42501`, `permission denied for table ...` | The same, word for word |
  | A signed-in user's token: a table or a function | 403, `42501`, `permission denied for table ...` | 403, `42501`, `direct access to the database API is not allowed` |
  | The same: `GET /rest/v1/` | 200, the API's description | 403, as the line above |
  | The secret key | Everything | Everything |

  The one difference is the wording of a refusal, and that a signed-in
  token is refused the API's description too. A gateway or monitor that
  asks `GET /rest/v1/` with the publishable key alone, as the bundled
  gateway's health check does, is answered as before. What the migrations
  add is for the mode: policies and grants for signed-in users, which the
  request gate keeps shut for every request that does not carry a
  registered gate secret. There is nothing to opt into and nothing to
  register while the mode is off: the backend uses the secret key, which
  the gate does not concern. No key is registered by a migration or by a
  first start; the gate refuses without one.
  `scripts/compose-db.test.sh` asks these questions of an install made with
  an older release, before and after upgrading it.
- **Plain Postgres, with the built-in sign-in or with Supabase Auth, and no
  PostgREST** (new Compose installs, `DB_DRIVER=postgres`). Nothing a client
  or an operator can see changes. The migrations add the `authz` schema, the
  policies and the guarded functions, and nothing uses them until the mode
  is on: the direct connection is the backend's privileged path, as it was,
  and there is no Data API to close. One thing is stricter for a login of
  your own: a login that is a member of `authenticated` or `anon`, is not a
  superuser, does not bypass row-level security and does not own the schema
  is treated as a user's and not as the deployment's, so the guarded
  functions no longer take its word for who is acting. `mike_app`, the
  owner and `service_role` are none of these.
- **Plain Postgres with a PostgREST of your own.** The gate is installed as
  PostgREST's `db_pre_request`, in the `authenticator` role's settings, when
  that role exists as the migrations run, and PostgREST must read its
  configuration from the database (`db-config`, its default). Check it after
  upgrading: a request with the publishable key and no gate secret must be
  refused. A PostgREST added later, or one that does not read the role's
  settings, has no gate, and the new policies then give a signed-in user
  their own rows over it. Set `db-pre-request = "authz.check_request"` in
  its configuration, or do not expose it.

The functions that used to take the acting user on trust still do for the
secret key and the direct connection. They now also check a signed-in
caller against the user they name, which nothing could reach before.

#### Keeping a long run's access

An answer or a tabular generation keeps running on the server after the
request that started it, for up to `STREAM_MAX_LIFETIME_MS` (four hours by
default), and acts with the access token of that request the whole time.
Nothing renews that token, so set the Supabase Auth JWT expiry (Dashboard:
Authentication, Sessions; locally `auth.jwt_expiry`) longer than the run
lifetime, for example 12 hours against four.

Two things keep that safe and working:

- The request gate refuses a token whose session has ended (signed out,
  "sign out everywhere", the account deleted, a time-boxed session past its
  end), on its next request, however long the token itself has left. The
  API answers that request 401 `session_expired` and clears the cookie, on
  every route and whichever of them is first to ask the database, so the
  browser goes to the sign-in page; Supabase Auth itself goes on answering
  for a time-boxed session until its token runs out. A user's token also
  reaches the Data API only with the backend's gate secret, so a copied
  token is no use on its own.
- For a web session (the auth cookie), the backend refreshes the session
  while handling a request when its token has less left than the run
  lifetime, or than half the token's own lifetime when that is shorter, and
  sets the new cookie in that response. Every run then starts with a token
  that outlasts it. A client that sends its own bearer token refreshes it
  itself.

With a JWT expiry shorter than the run lifetime, a run can lose database
access part-way, and the API logs a warning the first time it sees one.
Turn on Supabase Auth's secure password change and secure email change too:
a longer token is otherwise a longer window to change those with a copied
token.

#### Taking the secret key out of the API process

In one process (`WORKERS_MODE=thread` or `inline`) the worker's secret key is
still in the API's memory, even though no request uses it. To remove it, run
the worker separately and give the API no privileged database secret:

- API: `DB_ACCESS_MODE=user`, `WORKERS_MODE=none`, `SUPABASE_URL`,
  `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_GATE_SECRET`.
- Worker: `node dist/worker.js` through `scripts/run-role.sh worker`, with
  `SUPABASE_SECRET_KEY`.

On plain Postgres the same split is:

- API: `DB_ACCESS_MODE=user`, `WORKERS_MODE=none`, `MIKE_USER_DATABASE_URL`,
  and no `MIKE_DATABASE_URL`. With Supabase Auth also `SUPABASE_URL` and
  `SUPABASE_PUBLISHABLE_KEY`. With the built-in sign-in, either its own
  settings (`MIKE_AUTH_DATABASE_URL`, `MIKE_ACCOUNTS_DATABASE_URL` and
  `AUTH_SESSION_SECRET`, which an API cannot sign anybody in without), or
  none of them and `SIGN_IN_URL`: see
  [Sign-in as its own process](#sign-in-as-its-own-process).
- Worker: `MIKE_DATABASE_URL`, and with the built-in sign-in
  `MIKE_ACCOUNTS_DATABASE_URL`.

With workers in the process (`WORKERS_MODE=thread` or `inline`) and Supabase
Auth, the process still needs `SUPABASE_SECRET_KEY` on either driver:
account deletion and memory consolidation reach Supabase Auth's
administration from the worker.

In this arrangement the API refuses to start if `SUPABASE_SECRET_KEY`, a JWT
signing secret, a database URL or a database password is present in its
environment. `scripts/run-role.sh` takes them out before the process starts,
so one environment file can serve every role; a process started without the
launcher, from a file that has them, is refused. Keep that shared file
somewhere other than `backend/.env`: the backend reads `backend/.env` again as
it starts, which puts back what the launcher took out, and the API is refused.

#### Sign-in as its own process

With the built-in sign-in, an API that signs people in holds what begins a
session: the login that writes `auth.sessions` and the secret a token is
sealed with. Whoever copies both can write a session for any account. To
take that out of the API as well, run the sign-in routes as a third
process, beside the API and the worker. It is for plain Postgres with
`AUTH_DRIVER=builtin` and `DB_ACCESS_MODE=user`; Supabase Auth is a service
of its own already.

```bash
bash scripts/run-role.sh sign-in node dist/signIn.js
```

- Sign-in: `AUTH_DRIVER=builtin`, `DB_ACCESS_MODE=user`,
  `MIKE_AUTH_DATABASE_URL`, `MIKE_ACCOUNTS_DATABASE_URL`,
  `MIKE_USER_DATABASE_URL`, `AUTH_SESSION_SECRET`,
  `USER_API_KEYS_ENCRYPTION_SECRET` (authenticator secrets are encrypted
  with it), the mail settings, Redis where the API uses it, and
  `TRUST_PROXY_HOPS=1`. No `MIKE_DATABASE_URL`: the few rows of a profile it
  needs it reads as the person who has just signed in. It listens on
  `SIGN_IN_HOST:SIGN_IN_PORT` (default `127.0.0.1:3003`) and serves `/auth`
  and nothing else.
- API: as above, with `SIGN_IN_URL` naming that address and none of
  `MIKE_AUTH_DATABASE_URL`, `MIKE_ACCOUNTS_DATABASE_URL`,
  `AUTH_SESSION_SECRET`, `AUTH_HANDOFF_ENCRYPTION_SECRET` and
  `GOOGLE_SIGN_IN_OAUTH_CLIENT_SECRET`. It refuses to start with any of
  them. It passes every request under `/auth` on to the sign-in process as
  it came and the answer back, so browsers, the web app and the Word add-in
  keep the one address they have. A proxy of your own may send `/auth`
  there directly instead.
- Worker: as above.
- The database: `migrate.sh session-secret`, as in step 3 above.

The API then learns whose request it has by handing the database the token
it was sent (`auth_session_identity`), on the login that acts only as a
user. The same call keeps a session that is used alive and ends one older
than `AUTH_SESSION_MAX_DAYS`. Ending an account's sessions and asking for
its deletion are functions the user's own session calls. Nothing the API
holds names anybody whose token it was not given.

Bind the sign-in process where only the API can reach it. It takes the
caller's network address, which its attempt limits go by, from what the API
says, and anything else that can reach it could say otherwise.

Docker Compose runs this arrangement with `MIKE_USER_MODE=1`
([Turning it on](#turning-it-on)). `db-roles` creates the login, the one-shot
`user-mode-setup` registers the secret, and `sign-in`, `user-mode-worker` and
`storage-broker` start beside `backend`. Sign-in and the broker are on a
network of their own with the backend, published nowhere: no other container
reaches either. Every container is given the same env files; the launcher
starts each process with what its role holds, which is what the API's own
startup check then confirms. `scripts/compose-db.test.sh` runs this
arrangement, and switches an install off and on again. What that protects is
the API process: what it was started with, and so what a fault in it or a
copy of its environment gives away. The host's `.env` files and the
container's definition still hold every value, for whoever can read those.

Without the line the API reaches the database with its own rights and signs
people in itself, with the same accounts, sessions and data, and no migration
is involved in going either way. Outside Compose, `SIGN_IN_URL` counts only
where requests act as their user: with `DB_ACCESS_MODE=service` the backend
says once at startup that it is not used. `STORAGE_BROKER_URL` does not go by
the mode: an API that keeps it still needs the broker and `WORKERS_MODE=none`,
and refuses to start otherwise. On an install whose `.env` sets
`WORKERS_MODE` to something other than `none`, the one-shot refuses and says
to remove that line. Starting this release also puts the database, the
object store, Redis and the mail catcher on a second network, which
recreates those containers once; their volumes are untouched.

Not available where the API holds no secret key, because each needs it in a
request that has no signed-in user, or to write a table users may not:

- with Supabase Auth, first-run account setup (`POST /auth/setup`): see
  [The first account without the secret key](#the-first-account-without-the-secret-key).
  The built-in sign-in's own process serves it;
- redeeming the Word add-in's sign-in handoff (`POST /auth/handoff`), so the
  add-in's Google sign-in does not complete;
- usage totals for model calls made by the API (chat, tabular and memory
  turns): they are not recorded, for the deployment's own key or a stored
  one, and the usage page under-reports. Calls the worker makes are recorded.

The sign-in routes that are not available answer 403 with the code
`not_available_on_this_deployment`: a refusal the deployment chose, which
the web app and the Word add-in show as such, and not a server error.

Long runs need nothing extra in this arrangement: see "Keeping a long
run's access".

##### The first account without the secret key

Whether a deployment on Supabase Auth still needs its first account is a
question for Supabase Auth's administration, which takes the secret key. An
API that holds none cannot ask it, so with `MIKE_FIRST_RUN_SETUP=true` (the
`.env.example` default) it does not offer the setup page at all:
`GET /auth/options` answers `setupRequired: false`, whether or not anybody
has an account, `POST /auth/setup` is refused as above, and the API says so
once at startup. The login page then shows the ordinary sign-in form. Make
the first account one of these ways:

- **Before switching.** Start the deployment once in the default mode
  (`DB_ACCESS_MODE` unset), open the web app, and create the account on the
  setup page it shows. Then turn the mode on. An existing deployment that
  already has accounts needs nothing.
- **In Supabase Auth itself**, at any time. In the Supabase dashboard:
  Authentication, Users, Add user, with "Auto Confirm User". Or with the
  secret key, from a machine that holds it (never the API's environment):

  ```bash
  curl -X POST "$SUPABASE_URL/auth/v1/admin/users" \
    -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" \
    -H "Content-Type: application/json" \
    -d '{"email":"you@example.com","password":"...","email_confirm":true}'
  ```

  The database makes the account's profile with it.
- **By ordinary sign-up**, where the deployment sends mail and sign-up is
  open.

In one process (`WORKERS_MODE=thread` or `inline`) the API holds the secret
key for its workers, and first-run setup works as in the default mode.

#### Object storage through the storage broker

The API also holds the bucket's keys and the secret that signs download
links. The storage broker takes those out of it: a small private service
that holds them and, before touching any object, asks the database as the
signed-in user whether that user may read or write it.

```bash
bash scripts/run-role.sh storage-broker node dist/storageBroker.js
```

- Broker: the storage settings (`R2_*` or `STORAGE_DRIVER=fs`),
  `DOWNLOAD_SIGNING_SECRET`, `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`,
  `SUPABASE_GATE_SECRET`. With `STORAGE_DRIVER=fs` also `BACKEND_PUBLIC_URL`,
  the API's public address: upload and download links are signed against it,
  and default to `http://localhost:3001` (the worker needs it too when it
  does not share the API's port). It listens on
  `STORAGE_BROKER_HOST:STORAGE_BROKER_PORT` (default `127.0.0.1:3002`).
- API: `STORAGE_BROKER_URL` pointing at it, and none of the bucket keys or
  the signing secret; the API refuses to start if it has them.
- On plain Postgres the broker asks the database directly: give it
  `MIKE_USER_DATABASE_URL` in place of the three `SUPABASE_*` settings, and
  the same `AUTH_DRIVER` as the API, which says how the database checks a
  token. The API then sends it the same credential it hands the database: the
  caller's own token, as with Supabase.
- Docker Compose starts it with `MIKE_USER_MODE=1`, holding the bundled
  object store's keys, which the launcher then starts the backend without.
  Browsers still upload to and download from the object store's own
  address, with links the broker signed.

Bind the broker where only the API can reach it. It accepts any signed-in
user's token and serves exactly what that user may read, and it does not
authenticate the API itself. With Supabase Storage, use its S3-compatible
endpoint and S3 access keys: `STORAGE_DRIVER=supabase` needs the database
secret key, which the broker does not hold. The worker keeps its own storage
settings and does not use the broker.

#### What this does and does not cover

A copy of the API's environment no longer contains a credential that reads
other people's rows or files. It still contains what the API needs to act
for the users it serves, so:

- **With the built-in sign-in, an API that signs people in can still begin
  a session.** It holds `MIKE_AUTH_DATABASE_URL`, which writes the sessions
  table, and `AUTH_SESSION_SECRET`, which seals a session's token. Whoever
  copies both can write a session for any account and then present it as
  that user. Either alone is not enough: the table holds only sealed
  tokens, and the secret writes no row. To take both out of the API, run
  [sign-in as its own process](#sign-in-as-its-own-process); the API's
  environment then holds nothing that begins or reads a session. With
  Supabase Auth the API holds neither: sessions are GoTrue's, and the API
  has no key that signs a token.
- The sign-in process, where there is one, is then what the API was: a copy
  of its environment can begin a session for any account. It serves the
  sign-in routes and nothing else of the application, holds no login to
  Mike's data, and is reached by nothing but the API.
- On plain Postgres the database keeps what it verifies a credential with:
  the secret Supabase Auth's tokens are signed with, or the built-in
  sign-in's session secret. Each is readable by the schema's owner only,
  who can read every row anyway; no login of the backend reaches it.
- A session that reaches the database with `mike_user`'s URL can call, as
  that user, any function a signed-in user may call, with arguments of its
  own choosing, as it can through the Data API with the gate secret. Each
  function that acts for a user checks who is calling; a few answer yes or
  no about ids the caller must already hold (whether a version belongs to a
  document, whether an organization is personal) without asking.
- **What Compose's `MIKE_USER_MODE` leaves in the API.** It takes the
  database's privileged logins, what begins a session and the bucket's keys
  and `DOWNLOAD_SIGNING_SECRET` out of the API. The API still holds
  `USER_API_KEYS_ENCRYPTION_SECRET`, `MCP_CONNECTORS_ENCRYPTION_SECRET` and
  `REDIS_URL`, so code running in it can decrypt stored provider and
  connector credentials it can get the rows of. An install outside Compose
  that sets no `STORAGE_BROKER_URL` also leaves the bucket's keys there:
  code in that API can read and write every stored file directly in storage,
  without the database being asked.
- **The API still sees what it passes on to sign-in.** Every `/auth`
  request goes through it: the passwords, one-time codes and authenticator
  codes people type, and the session cookies that come back. Code running
  in the API can read them as they pass, for the people who sign in while
  it runs. It also tells the sign-in process the caller's network address,
  and shares Redis with it, so it can make attempts look as if they came
  from elsewhere or clear the counters: the sign-in attempt limits do not
  hold against the API itself. Point a proxy of your own at the sign-in
  process for `/auth` if the API should see none of this.
- **What a copy of `mike_user`'s URL can do without any session.** It
  reads no row. It can use the server: hold its share of connections (the
  login's connection limit, 60 unless set, bounds that; other logins keep
  theirs), take advisory locks, send `NOTIFY`, and create large objects,
  which Postgres lets any role do and which fill disk until an
  administrator removes them (`lo_compat_privileges` is off by default, so
  it reads and changes only its own). `LOCK TABLE` needs a privilege on the
  table; as `authenticated` it has one on the tables signed-in users read
  or write, and while it holds such a lock other statements on that table
  wait, and give up at their own statement timeout (a minute, for the
  backend's). None of it reads or changes anybody's data; all of it ends
  when the login's password is changed and its connections are closed.
  Revoking these from one role needs a superuser and is not something every
  managed Postgres allows, so the scripts do not. If the server is yours,
  `revoke execute on function lo_creat(integer), lo_create(oid),
  lo_from_bytea(oid, bytea) from public` closes the large objects.
- **An open transaction is believed for five minutes.** The database ties a
  request's identity to its transaction. The backend's are one statement
  long. Somebody using the login directly can keep one open; after five
  minutes the database stops believing it, signed out or not.

- The gate secret plus an attacker's own account gives that account's own
  access, including to the database functions directly. Rules the backend
  enforces in its own code and the database does not (rate limits, some
  step-up checks on personal settings) do not bind such requests, and they
  leave no entry in the audit log, which the backend writes.
- Stored provider keys are encrypted with `USER_API_KEYS_ENCRYPTION_SECRET`,
  which the API holds, and any member of an organization can make the API
  use the organization's key. A copied environment together with a member's
  account can therefore decrypt that organization's provider keys. Rotate
  them when a member with access you no longer trust leaves.

### Deleting stored credentials nobody uses

Mike stores credentials people connect: saved model provider, search and
CourtListener keys, remote MCP connectors with a token or headers, and Google
Drive, Gmail and Calendar connections. Each records when it was last used (at
most once an hour). Set `STORED_CREDENTIAL_MAX_IDLE_DAYS` to a whole number of
days to delete the ones unused for longer; the person connects again to carry
on. The background sweep (every
`STALE_SWEEP_INTERVAL_MS`) does the deleting and logs how many it removed from
each table.

It is off by default: unset, blank or not a whole number of days deletes
nothing. A credential's idle time counts from its last use or its last change,
whichever is later, and never from before tracking began: nothing is deleted
until the period has passed since 2026-12-15 and since this deployment
applied `20261215_07_stored_credential_last_used.sql`.

What counts as use differs by kind:

- **Connectors and Google connections** are used when Mike calls the service
  with them: a remote MCP server is contacted, or a Drive, Gmail or Calendar
  request is made.
- **Saved keys** (model provider, search, CourtListener) are used when they
  are loaded to run work, such as a chat turn or a review. All of a person's
  or organization's enabled keys are loaded together, so each of them counts
  as used whether or not that piece of work calls its provider. A saved key
  for a provider nobody calls therefore expires only once its owner stops
  running work altogether, not while they keep working with other providers.

Showing a list of configured models does not count as use, and neither does
the background refresh of a connector's OAuth token. Saving a key again,
reconnecting, or changing a connection's settings counts as a change and
restarts the period.

A saved key whose provider its owner turned off is never loaded, so it is
never used. When it goes idle its secret is erased, but the provider stays off
for that person or organization, the deployment's own key included, until
they turn it back on or save a new key.

A deleted remote MCP connector goes with its tool list and tool-call audit
log, as when its owner removes it. Google grants are removed from Mike only;
they are not revoked at Google.

### The bundled Supabase's JWT secret

This is about Compose installs that have Supabase, from before
[new ones did without](#new-compose-installs-do-without-supabase). A new one has no
such secret, and `supabase-guard` lets it pass.

The stack's Postgres, Auth and data API (PostgREST) trust every JWT
signed with `SUPABASE_JWT_SECRET`. The backend's two Supabase keys are such
JWTs:

- `SUPABASE_PUBLISHABLE_KEY` carries the `anon` role.
- `SUPABASE_SECRET_KEY` carries `service_role`, which bypasses row-level
  security and may use Auth's admin API.

Anyone who knows the secret can sign a `service_role` token. The gateway
passes `/rest/v1` and `/auth/v1` through to those services, so each install
needs a secret nobody else has. The database, Auth, the data API and
`supabase-guard` use it. The `backend`, `skill-sync` and `storage-cors`
containers receive it too, because Compose hands them the compose-root
`.env`, but `backend/scripts/run-role.sh` starts their processes without it,
so no Mike process can read it.

`npm run setup:secrets` writes all three values to the compose-root `.env`:
a random 64-character secret, and both keys signed with it (HS256, valid for
ten years). As with the other secrets, it fills in only values that are
missing, empty, or one of Supabase's published demo values, and never
changes a secret that is already set. The published values are the ones the
Supabase CLI uses and the ones in Supabase's self-hosting template. Two
cases differ:

- If you set your own `SUPABASE_JWT_SECRET`, it signs any missing key with
  that secret. Write it on one line, unquoted or in plain quotes, using only
  letters, digits and `._~+/=:@%-`. Compose reads `#`, `$` and escapes
  differently from the script, so it refuses to sign with any other value.
- If a key is set to a non-demo value and there is no secret, it changes
  nothing and stops with a message naming `SUPABASE_JWT_SECRET`. Set it to
  the secret that signed the key, or delete both keys to start over.

Before the database, Auth or the data API starts, the `supabase-guard` job
checks four things:

- the secret is set;
- it is at least 32 characters long;
- it is not a demo secret Supabase publishes;
- it signed both keys, each with its own role, and neither has expired.

If a check fails, `docker compose up` stops with `service "supabase-guard"
didn't complete successfully`, and `docker compose logs supabase-guard`
names the variable at fault and the change that fixes it, never its value.
Like `storage-guard`, the job runs without network access or `env_file`.

An install that followed an earlier version of this guide has its own secret
in `docker-compose.yml` and the keys in the compose-root `.env`. To upgrade
it without signing anyone out:

1. Copy the secret to `SUPABASE_JWT_SECRET` in that `.env`.
2. Take the secret out of `docker-compose.yml`. If it is the only change you
   made to that file, run `git checkout docker-compose.yml`. If you made
   others, such as the SAML settings below, keep them: run `git stash`
   before updating and `git stash pop` after, and where the two disagree on
   the three JWT secret lines, take the new file's.
3. Update the checkout and run `docker compose up -d`.

The keys stay valid. An install still on the demo values needs
`npm run setup:secrets` and then `docker compose up -d`.

`npm run setup:secrets` writes the Supabase values only to the compose-root
`.env`. An install that keeps everything in that file and has no
`backend/.env` gets the backend's two secrets there as well. An install with
only `backend/.env` has no compose-root `.env` to write to. If it already has
data, start with an empty one, because `.env.example` asks for a new install's
database: run `touch .env`, then `npm run setup:secrets`. A new install starts
with `cp .env.example .env`.

Before it writes to a file, the command closes it to users who are neither
the file's owner nor in its group, because `cp .env.example .env` leaves
the copy readable by everyone on the machine. If it cannot, for example
because you are not the file's owner, it stops without writing anything to
that file.

After writing, the command checks the values the way `supabase-guard` does.
A key you set yourself that has expired, carries the wrong role or was
signed with another secret makes it fail with the fix, rather than leaving
`docker compose up` to fail. If one of the three is set in your shell to
another value than the file's, Compose uses the shell's, so the command
writes none of them and says so. It also leaves to `supabase-guard`, and
says so, a `$` reference or a secret that is not written plainly.

To rotate the secret, delete all three values, run `npm run setup:secrets`,
then run `docker compose up -d`. That recreates every service that reads
them. Access tokens signed with the old secret stop validating, so users may
have to sign in again. Stored data is unaffected.

The gateway's public listener binds `127.0.0.1` unless
`GATEWAY_BIND_ADDRESS` in the compose-root `.env` says otherwise. Browsers
reach it for Auth's mailed confirmation, email-change and password-reset
links and for the Google sign-in callback, which Auth builds from
`SUPABASE_PUBLIC_URL`. When users open Mike from other machines, either:

- point `SUPABASE_PUBLIC_URL` at an https host on your reverse proxy that
  forwards to `127.0.0.1:54321`; or
- set `GATEWAY_BIND_ADDRESS` to `0.0.0.0`, or to one interface's address, to
  publish the port itself.

Whichever you choose, the backend refuses the published demo keys whenever
`FRONTEND_URL` or `API_PUBLIC_URL` is not a loopback address.

### Object storage

`STORAGE_DRIVER` decides where uploaded and generated files are kept. The
bucket or container must already exist and be private.

| `STORAGE_DRIVER` | Files are kept in | Settings |
| --- | --- | --- |
| `s3`, or empty | Any S3-compatible service: Amazon S3, Cloudflare R2, MinIO, RustFS | `S3_*`, below |
| `supabase` | A bucket of the Supabase project | `SUPABASE_STORAGE_BUCKET` |
| `azure` | Azure Blob Storage. **Experimental** | [Azure Blob Storage](#azure-blob-storage) |
| `gcs` | Google Cloud Storage. **Experimental** | [Google Cloud Storage](#google-cloud-storage) |

The desktop app uses a fifth, `fs`, which keeps files on its own disk. Changing
the driver, the bucket or the container does not move files that are already
stored: copy them first, with the same names.

The S3 settings:

| Setting | |
| --- | --- |
| `S3_ENDPOINT_URL` | The service's address, without the bucket: `https://s3.eu-west-1.amazonaws.com`, or `https://<account-id>.r2.cloudflarestorage.com` |
| `S3_REGION` | The bucket's region. Amazon S3 needs it; R2, MinIO and RustFS accept the default, `auto` |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | A key that can read, write, list and delete in the bucket |
| `S3_BUCKET_NAME` | Default `mike` |
| `S3_PUBLIC_ENDPOINT_URL` | Only when browsers reach the service at another address than the backend does |

All but `S3_REGION` were named `R2_*` before, though they were never only for
Cloudflare R2. **The old names still work**, so an existing deployment needs no
change. Where both names are set, `S3_*` is used, and the backend's boot log
says so when they differ. An older backend image reads only `R2_*`: keep those
until every backend runs a release that knows the new names.

Docker Compose sets the `S3_*` values for its own store, so they have no effect
in an env file there, except `S3_PUBLIC_ENDPOINT_URL` in the compose-root
`.env`. `STORAGE_DRIVER` and the `AZURE_*` and `GCS_*` settings do work in
`backend/.env`; the bundled store then runs unused.

#### Azure Blob Storage

> **Experimental.** It has run only against Microsoft's local emulator, never a
> real Azure account. Try it with test files before real documents.

```bash
STORAGE_DRIVER=azure
AZURE_STORAGE_CONNECTION_STRING="DefaultEndpointsProtocol=https;AccountName=...;AccountKey=...;EndpointSuffix=core.windows.net"
AZURE_STORAGE_CONTAINER_NAME=mike
```

Allow browser uploads under the storage account's **Resource sharing (CORS) >
Blob service**: your front end's exact origin, methods `PUT` and `HEAD`, allowed
headers `content-type,x-ms-blob-type`.

What it does not do:

- **Managed identity or Microsoft Entra ID.** It needs the account key, which
  can do anything in the storage account. Give Mike an account of its own.
- **Private accounts.** Browsers upload straight to Azure, so an account that
  only a private network reaches does not work.
- **Bind an upload's size and type to its URL.** Azure's signed URLs cannot. The
  backend checks both afterwards and deletes a file that does not match, so a
  signed-in person could briefly store something larger than allowed.

#### Google Cloud Storage

> **Experimental.** It has run only against a local emulator that does not check
> signatures, never a real Google Cloud project. Try it with test files before
> real documents.

```bash
STORAGE_DRIVER=gcs
GCS_BUCKET_NAME=your-bucket
# A key file; leave it out on Google Cloud to use the machine's service account.
GOOGLE_APPLICATION_CREDENTIALS=/path/to/key.json
```

The service account needs `roles/storage.objectAdmin` on the bucket. Without a
key file it also needs `roles/iam.serviceAccountTokenCreator` on itself, or
signing fails and with it every browser upload and download. In a container, the
key file has to be mounted and readable by the backend's user.

Allow browser uploads with `gcloud storage buckets update gs://your-bucket
--cors-file=cors.json`:

```json
[
  {
    "origin": ["https://your-mike.example"],
    "method": ["PUT", "HEAD"],
    "responseHeader": ["Content-Type", "ETag"],
    "maxAgeSeconds": 3600
  }
]
```

What it does not do:

- **Take credentials from a variable.** Only a key file or the machine's own
  service account.
- **Bind an upload's size to its URL.** As with Azure, the backend checks it
  afterwards.

### Object-storage CORS for direct uploads

Mike's upload-session API gives an authenticated browser a short-lived signed
`PUT` URL for one specific staging object. The bucket must therefore allow
browser `PUT` requests from each deployed frontend origin. Configure the
equivalent of this CORS policy in Cloudflare R2, MinIO, RustFS, or the selected
S3-compatible provider:

```json
[
  {
    "AllowedOrigins": ["https://your-mike.example"],
    "AllowedMethods": ["PUT", "HEAD"],
    "AllowedHeaders": ["Content-Type", "x-amz-*"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3600
  }
]
```

List exact trusted origins; do not use `*` for a production deployment. The
signed URL authorizes only its generated object key and expires independently
of the CORS cache.

With Docker Compose, two settings in the compose-root `.env` decide whether
browser uploads work from anywhere other than the machine running the stack:

- `FRONTEND_URL`, `WORD_ADDIN_URL` and `ALLOWED_ORIGINS` decide which origins
  the bundled storage bucket allows: exactly the origins the backend's own
  CORS trusts. On every `docker compose up` the `storage-cors` job runs
  `docker/storage-cors.mjs` in the backend image, with the backend's
  `env_file`s and overrides, through the backend's own origin parser
  (`backend/src/lib/origins.ts`), and `createbucket` installs the result. So
  an extra trusted client listed in `ALLOWED_ORIGINS` (a second hostname, or a
  developer's `http://localhost:3000` against a public deployment) can upload
  as well as call the API, and changing any of them and re-running `up`
  updates the bucket. `FRONTEND_URL` and `WORD_ADDIN_URL` are reduced to their
  `scheme://host[:port]`. If either is not an absolute http(s) URL with a DNS
  or IP host (no scheme, or an underscore host such as `mike_app`), or the
  backend image predates `origins.ts`, the job does not stop the stack: it
  logs a `storage-cors:` line naming the value and installs a policy that
  allows only the loopback development origins (plus any valid ones), so
  uploads from that origin are refused until it is fixed. Read it with
  `docker compose logs storage-cors`.
  An `ALLOWED_ORIGINS` entry must be an exact origin such as
  `https://review.example.com` (no path, lower-case host), because the
  backend matches it byte for byte; any other entry is skipped with a warning
  in the job's log. Outside `NODE_ENV=production` the backend also trusts
  `http://localhost:3000` and `https://localhost:3200` when `FRONTEND_URL` or
  `WORD_ADDIN_URL` is unset, and so does the bucket.
- `S3_PUBLIC_ENDPOINT_URL` is the storage URL the backend signs for browsers.
  It defaults to `http://localhost:${STORAGE_PORT:-9000}`, which is correct
  only when the browser runs on the same machine. For any other host, set it
  to a URL that reaches the storage service from users' browsers: a
  dedicated https host such as `https://storage.mike.example` on the reverse
  proxy in front of Mike, forwarded to `storage:9000` with the `Host` header
  preserved (the signature covers it). Do not use a path on the app's host
  (`https://mike.example/storage`): the URL is signed path-style, so the
  prefix is part of the signature, and a proxy that strips it breaks the
  signature (403) while one that keeps it makes storage look for a bucket
  named `storage` (404). Forwarding a public host to `storage:9000` publishes
  the whole S3 API, so its root credentials are what protect every stored
  file. Before setting a non-loopback `S3_PUBLIC_ENDPOINT_URL`, give storage
  its own credentials: `npm run setup:secrets` writes a random
  `STORAGE_ACCESS_KEY` and `STORAGE_SECRET_KEY` to the compose-root `.env`
  (or set your own), and the next `docker compose up` applies them to
  storage, `createbucket`, `skill-sync` and the backend together; stored files
  are kept. Left unset they are RustFS's published default pair, and then
  the `storage-guard` job stops storage from starting and the backend refuses
  to boot while `S3_PUBLIC_ENDPOINT_URL` is not loopback. Do not publish the
  storage port itself (it is bound to `127.0.0.1`).

On boot the backend logs a `[storage]` warning when `FRONTEND_URL` is not a
loopback address but the public storage endpoint is loopback, a bare service
name such as `storage`, or `http` under an `https` front end. Each of those
makes every upload fail in the browser with a bare network error.

The backend still verifies the uploaded byte count and
copies accepted bytes to a non-signed, sealed key before queuing processing.
Each file is verified and queued as soon as its individual `PUT` completes;
the remaining files in the same session may continue uploading while the
worker creates documents or document versions from earlier files. Success and
definite transfer failure are both reported through the file's idempotent
completion endpoint. The client retries that control request and then polls the
session, whose status is derived from its file rows; there is no separate
session-wide completion request.

Upload sessions accept at most 50 supported files, 100 MB per file, and 2 GB
in total. Users may run multiple independent upload sessions concurrently and,
by default, may create at most 50 sessions per hour. Upload-session mutation,
polling, and hourly creation limits can be overridden with the
`RATE_LIMIT_UPLOAD_SESSION_*` environment variables documented in
`backend/.env.example`; missing or invalid values use the documented defaults.
Sessions that update the same mutable document version remain mutually
exclusive. Sessions
expire after 30 minutes, extended by a further 30 minutes each time a file
completes so a slow batch is not destroyed mid-upload, up to four hours from
creation; individual signed URLs expire after 15 minutes and can
be refreshed while the session is pending. These limits are enforced atomically
in PostgreSQL, not only in the browser.

The Express process also runs a durable upload-processing pool. By default,
each backend replica claims up to 8 jobs concurrently while PostgreSQL limits
each user to two active jobs across all replicas. Override these defaults with
`UPLOAD_PROCESSING_CONCURRENCY` (capped at 64) and
`UPLOAD_PROCESSING_MAX_RUNNING_PER_USER`. One loop per replica claims for the
whole pool, so the pool size does not change idle query load. When the API and
the worker share a process (`WORKERS_MODE=thread` or `inline`), the API signals
the worker as it queues a job and the worker signals itself when a retry comes
due, so jobs are claimed at once and the empty queue is only polled as a
backstop, slowing from once a second to once every 15 seconds. A standalone
worker process (`WORKERS_MODE=none`) hears the API through Redis, when that is
the selected transport, and works the same way; without Redis, or while its
connection is down, it polls once a second.
With several replicas, a job is claimed at once by the replica that queued it;
only when that replica's pool is full does it wait for another replica's next
poll, at most 15 seconds. Workers claim jobs
with database leases, retry a failed file up to three times, and clean expired,
cancelled, and terminally failed temporary objects. A single document
conversion is killed after `UPLOAD_CONVERT_TIMEOUT_MS` (default 120000, clamped
to 10000-600000) and a worker stops renewing its lease after
`UPLOAD_JOB_WALL_CLOCK_MS` (default 900000, clamped to 60000-3600000) so a
wedged job is recovered by another worker instead of holding its slot.
Each claim has a distinct lease, even when the same process picks up the job
again. A worker that loses its lease or reaches its time limit discards a
late conversion result. Operations already sent to storage can still finish.
Terminal session metadata is retained
for seven days so clients can inspect outcomes, then deleted in bounded cleanup
batches.
Deployments must therefore run `backend/src/index.ts`
(the normal `npm start` entry point), rather than importing the Express app
without starting its worker.

Model-provider keys can be configured globally in `backend/.env` or per user
under **Settings > API Keys**. CourtListener tokens are never read from
`backend/.env`: each user saves their own under **Settings > Connectors**, or an
organization admin saves one for its members; see
[CourtListener](courtlistener.md). In a user's Personal workspace, a personal
key takes precedence over the matching globally configured key; removing the
personal key restores the global key as the fallback. Work in an organization
never uses personal keys: it runs on the organization's key for a provider,
and otherwise on the globally configured key.

### Error tracking

Error reports are sent to the Mike project's own Sentry by default, so the
maintainers can fix failures encountered by forks and self-hosted installs.
Before network transmission, every runtime rebuilds reports from an explicit
allowlist: code locations and line numbers, controlled operation labels,
HTTP method/status and normalized routes, validated correlation IDs, release,
and environment. Client document filenames, document text, raw error and
console messages, request URLs/queries/headers/bodies, user identities, and
breadcrumbs are excluded. Automatic sessions, replay, attachments, traces,
and other non-error payloads are blocked. The same boundary applies to
community and official installations. See the [observability guide](observability.md)
for the exact policy, source-map behavior, and limitations.
To opt out, set `SENTRY_DISABLED=true`
(`REACT_APP_SENTRY_DISABLED=true` for the add-in build). The web image's
`NEXT_PUBLIC_SENTRY_DISABLED` is a default for the server and browser tunnel;
an explicit runtime `SENTRY_DISABLED` overrides it. To use your own Sentry
instead, set the matching `*_SENTRY_DSN`.

For the compose stack that is `SENTRY_DISABLED=true` in the root `.env`
(the backend reads it through `env_file`; the Next server receives it from
compose and applies it to the browser's reports as well, which all pass
through it). It therefore works for the published images without a rebuild.
To report to your own Sentry instead, set `SENTRY_DSN` (backend) and
`FRONTEND_SENTRY_DSN` (web app; the Next server forwards browser reports
there at runtime). What is reported, what is scrubbed, and how to verify are
in [observability.md](observability.md).

Default reporting assumes an install runs built code. Run the built backend
(`node dist/index.js` or `npm start`) and the web app with `next start` under
`NODE_ENV=production`. A backend run from its TypeScript source (`tsx
src/index.ts`, `bun src/index.ts`, under pm2, systemd or anything else) is a
development build and does not report unless `SENTRY_DSN` is set or
`SENTRY_SOURCE_RUN_IS_INSTALL=true` declares it an install (it then reports
like the compiled image: Mike project by default, `environment=self-hosted`,
`build_mode=production`). `next start`
keeps an exported `NODE_ENV=development` (the root `.env.example` ships one),
and the web app then counts as a development build and turns its reporting
off. The web image sets `NODE_ENV=production`, so this only affects a
non-Docker frontend started from that env.

## Authentication email

This is about Supabase Auth, which sends signup, email-change, and
password-recovery messages. The [built-in sign-in](plain-postgres.md#mail) sends its
own, has the `SMTP_*` settings for it, and is not affected by anything in this section.
Configure production SMTP in the Supabase dashboard; Mike does not require a
Resend API key for these messages.

In **Authentication > URL Configuration**, set the Site URL to the deployed
frontend origin and add that origin's `/auth/callback` URL to the redirect
allow list. For example:

```text
https://your-mike.example/auth/callback
```

Enable email confirmation for production signups. Keep secure email change
enabled so Supabase requires confirmation from both the current and proposed
addresses. Set the minimum password length to 10; this applies when passwords
are created or changed and does not invalidate existing shorter passwords. The
same callback handles signup confirmation, confirmed email
changes, and password-recovery links before sending the user to the appropriate
Mike page.

Review the Supabase email templates after changing the public Site URL, and
test every link against the deployed frontend before inviting users. Existing
deployments must also apply the latest migration so confirmed email changes are
mirrored into `user_profiles`.

### Mailed codes and attempt limits

Every link Supabase Auth mails (signup confirmation, email change, password
recovery) carries a numeric code, and Auth's `/verify` endpoint also accepts
that code typed together with the address. A code is only as strong as the
number of guesses allowed during its lifetime: a 6-digit code that stays
valid for 24 hours, with unlimited attempts, can be found in under an hour
from one machine. Shares and organization invitations are matched to a
confirmed address, so a guessed confirmation code also hands over whatever
was shared with that address.

**Bundled Docker Compose Auth.** `docker-compose.yml` and
`supabase/gateway.conf` set this up:

- 10-digit codes (`GOTRUE_MAILER_OTP_LENGTH`, the most Auth accepts; Mike has
  no screen that takes a typed code) that expire after 10 minutes
  (`GOTRUE_MAILER_OTP_EXP`, default `600`; raise it in the root `.env` if
  your users read mail later, up to `3600`).
- Auth's own per-client limits (`GOTRUE_RATE_LIMIT_VERIFY`,
  `GOTRUE_RATE_LIMIT_TOKEN_REFRESH`, `GOTRUE_RATE_LIMIT_OTP`). Auth applies
  them only when `GOTRUE_RATE_LIMIT_HEADER` names a header carrying the client
  address; the gateway overwrites `X-Mike-Client-IP` with the caller's
  address on every request.
- A per-client nginx limit on `/auth/v1/verify` (10 a minute), answering
  `429`.
- Backoff on failed `/auth/v1/verify` attempts, described below.
- The public gateway port (`GATEWAY_PORT`, the address in
  `SUPABASE_PUBLIC_URL`) serves only these Auth paths, and answers `404` for
  everything else under `/auth/v1/`:

  | Path | Who opens it |
  |---|---|
  | `/auth/v1/verify` | The link in a confirmation, email-change or password-reset message |
  | `/auth/v1/authorize`, `/auth/v1/callback` | The browser, redirected to Google and back |
  | `/auth/v1/sso/saml/acs`, `/auth/v1/sso/saml/metadata` | A SAML identity provider and its administrator |
  | `/auth/v1/admin/...`, `/auth/v1/invite` | An operator's script holding the service-role key (Auth refuses these without it) |

  The list names what is served, not what is refused, so an endpoint this
  guide never mentions, or one a later Auth release adds, is closed until
  someone adds it to `supabase/gateway.conf`.
- Signing in with a password, refreshing a session and exchanging a sign-in
  code (all `/auth/v1/token`) are therefore not served publicly. They go
  through Mike (`POST /api/auth/login` and the session cookie), which
  refuses further attempts on an account after 10 wrong passwords in 15
  minutes, whatever addresses they come from
  (`RATE_LIMIT_AUTH_ACCOUNT_MAX`). Auth's own limits count per client
  address only.
- Neither is GoTrue's own `/auth/v1/signup`. Accounts are created through
  Mike (`POST /api/auth/signup`), which takes an email address only: the
  password is chosen after opening the mailed link, so an account never
  carries a password picked by someone without the mailbox.
- Nor are Auth's anonymous mail endpoints (`/auth/v1/otp`,
  `/auth/v1/recover`, `/auth/v1/magiclink`, `/auth/v1/resend`; see
  "Authentication mail budget" below) or its second-factor check
  (`/auth/v1/factors/<id>/verify`, which Mike counts per user).
- The backend reaches all of Auth through the gateway's internal listener
  (`http://gateway:8001`), which Compose does not publish. Keep it that way:
  whoever can reach that port can call Auth past every limit above.

**Backoff on failed attempts.** A flat limit alone lets one client keep
trying a code at the limit's rate for as long as it likes. The gateway also
counts the attempts Auth refuses (a wrong or expired link or code; successful
ones are never counted) and makes each further failure cost more time:

| Failures in a row | Wait before the next attempt |
|---|---|
| 1 to 4 | none |
| 5 | 30 seconds |
| 6, 7, 8 | 1, 2, 4 minutes |
| 9 or more | 5 minutes |

The longest wait is shorter than the 10 minutes a mailed link is valid
(`GOTRUE_MAILER_OTP_EXP`), so a link that arrives while its owner is waiting
is still valid when the wait ends. Keep `$mike_verify_max_wait_seconds` below
that lifetime if you change either.

An attempt made during the wait answers `429` with a `Retry-After` header
and is not passed to Auth, so it cannot test a code and does not lengthen the
wait. Nobody is locked out for good: when the wait is over the next attempt
goes through, a correct link or code clears the record, and the record is
forgotten one hour after the last failure. Someone who opens a stale link a
few times, or opens the same link twice, never reaches a wait.

Failures are counted under two keys:

- **The client address**, for links and typed codes alike (an IPv6 address
  counts as its /64). With the numbers above one address gets at most 9
  attempts during a code's 10 minutes, and at most about 12 an hour after
  that, against about 110 and 600 under the flat limit alone. A code has
  10^10 values.
- **The address a typed code is for**, whatever client sends it. Guesses
  typed against one mailbox from many client addresses share one record, so
  spreading them does not help. The mailed **link** carries a hash instead of
  the address and is not held back by this key: while someone else is
  guessing codes for an address, its owner can still open the link. Only a
  correct code *typed* for that address has to wait, for 5 minutes at most,
  and Mike has no screen that takes a typed code.

What this does not cover: someone who knows an address can compute the hash
a link would carry for each code and try those from many client addresses.
Those attempts name no address, so only the per-client record and the flat
limits apply to each. Reaching a 1% chance of hitting a live code for one
account within a day takes several hundred thousand client addresses, each
kept at it all day.

The numbers are `js_var` lines near the top of `supabase/gateway.conf`
(`$mike_verify_free_failures`, `$mike_verify_base_wait_seconds`,
`$mike_verify_max_wait_seconds`, `$mike_verify_quiet_seconds`); recreate the
`gateway` container after changing them. The logic is
`supabase/verify_backoff.js`, run by nginx's njs module: Compose pins the
gateway image to a release line that ships it and loads it on the command
line. The record is kept in the gateway's memory, shared by its worker
processes, and starts empty when the container restarts. If you run more
than one gateway, each keeps its own. Refusals are logged by the gateway
(`docker compose logs gateway | grep "verify backoff"`).

The gateway keys its limits on the TCP peer address. If you put your own
reverse proxy (Traefik, Caddy, a load balancer) in front of the gateway, every
user then shares the proxy's address and its budget. Add `set_real_ip_from
<proxy address or range>;` and `real_ip_header <header>;` to the public server
in `supabase/gateway.conf`, naming a header your proxy **overwrites** with
the client address. Never trust a header the client itself can send.

Existing Compose deployments get these settings only when the `auth` and
`gateway` containers are recreated with the new files and the backend picks
up its new `SUPABASE_URL`:

```bash
git pull   # or check out the release tag: the whole checkout, not single files
docker compose up -d --force-recreate auth gateway backend skill-sync
```

`docker-compose.yml` mounts files from `supabase/` and `docker/` and they
change together between releases, so update the whole checkout. A newer
`docker-compose.yml` beside older copies of those files may not start:
without `supabase/verify_backoff.js` nginx refuses the gateway's
configuration, and without the scripts under `docker/` the checks that run
before the database and Auth do not exist.

The `gateway` service carries a `mike.gateway-config` label holding a digest
of `supabase/gateway.conf` and `supabase/verify_backoff.js`, so a plain
`docker compose up -d` also recreates the gateway whenever a release changes
either file. nginx reads them only at start: if you edit them yourself,
recreate the gateway (`docker compose up -d --force-recreate gateway`).
After an upgrade, check that the public listener refuses a password:

```bash
curl -s -o /dev/null -w '%{http_code}\n' -X POST \
  "$SUPABASE_PUBLIC_URL/auth/v1/token?grant_type=password"   # expect 404
```

If you run the backend outside this Compose file but against its gateway,
point its `SUPABASE_URL` at a gateway address it can reach on port 8001 (keep
that port private), or sign-in and sign-up will answer `404`. Also set its
`SUPABASE_PUBLIC_URL` to the address browsers use for the public listener
(the same value as in the compose-root `.env`): the backend sends browsers
there to start Google sign-in, and without it they would be sent to the
private address. Compose sets both for its own backend. Links mailed before the
change keep their old length and expiry until they are used or expire.

Accounts that signed up before this change and never confirmed their address
still carry the password typed at sign-up. Migration
`20261215_01_clear_unconfirmed_signup_passwords.sql` removes it, on the bundled
stack and on hosted Supabase alike, so nobody can sign in to such an account
with a password chosen before the mailbox was proven. Their owners sign up
again (or open the link they already have, if it is still valid) and choose a
password after confirming. Confirmed accounts are not touched.

**Hosted Supabase.** The repository does not set a hosted project's Auth
settings. Check these in the Supabase dashboard:

- **Authentication > Rate Limits**: keep "Token verifications" (per 5 minutes
  per IP) and "Sign-ups and sign-ins" at their defaults (30) or lower.
- **Authentication > Providers > Email**: keep "Confirm email" and "Secure
  email change" on; set "Email OTP Length" to 10 and "Email OTP Expiration"
  to 600-3600 seconds (it must not be the 86400 maximum).
- Keep `SUPABASE_PUBLISHABLE_KEY` on the server, as Mike already does. With
  the project URL and that key, anyone can call Auth's own sign-up directly
  and attach a password of their choice to an address they do not own before
  its owner confirms it.

**Never set `GOTRUE_MAILER_AUTOCONFIRM=true` (hosted: "Confirm email" off)
on an instance other people can reach.** Without confirmation, anyone who
signs up with an address that has no account yet immediately receives every
share and organization invitation already addressed to it.

### Authentication mail budget

Supabase Auth counts every message it sends (sign-up confirmation, password
recovery, email change) against **one** hourly limit for the whole instance,
not per user or per client. Once it is spent, nobody receives any of these
messages until the hour ends. Sign-up and password reset need no account;
Mike limits them like this:

| Limit | Default | Variable |
|---|---|---|
| Sign-up and reset requests per client address | 10 per hour | `RATE_LIMIT_AUTH_EMAIL_MAX` |
| Sign-up and reset mail to one mailbox, whatever the client | 5 per hour | `RATE_LIMIT_AUTH_MAIL_RECIPIENT_MAX_PER_HOUR` |
| Everything Auth sends, bundled Compose Auth | 100 per hour | `GOTRUE_RATE_LIMIT_EMAIL_SENT` (root `.env`) |

On the bundled stack these cover all anonymous Auth mail, because the gateway
does not serve Auth's own mail endpoints publicly (see above).

The mailbox key ignores case and a `+tag`, and is stored as a digest. A
password reset that the mailbox limit refuses still answers `204` with an
empty body, like every other reset request, so the screen never tells anyone
whether an account exists. Whether a request is refused depends only on how
often the address was asked for, not on whether it has an account; a client
that inspects the response headers can tell a refused request from a
processed one, which also sets the reset flow's cookie. (The per-client limit
answers `429`, which says nothing about any address.) A sign-up it refuses
answers `429`. Sign-ups refused for any other reason (sign-up closed, an
invalid or disposable address, or refused by Auth) mailed nobody and are not
counted.

`GOTRUE_RATE_LIMIT_EMAIL_SENT` defaults to 100 an hour, where Auth's own
default is 30. That leaves room for ordinary traffic, such as a team signing
up together, and spending it through Mike takes more than three times as many
client addresses as 30 would. In exchange, misuse can make Auth send up to
100 messages an hour through your SMTP account (an address change counts
once but mails both the old and the new address).
Raise it if legitimate mail is refused (Auth then answers
`over_email_send_rate_limit`); lower it if your SMTP plan allows less. Give
it a plain number: Auth reads `N/duration` as a different kind of limit. No
part of it is reserved for any kind of mail: sign-up, reset and signed-in
email-change messages all draw on it.

Not covered yet:

- Anonymous sign-up and reset requests through the backend, spread over
  several client addresses and different mailboxes, can still use up the
  whole budget, after which nobody receives sign-up, recovery or
  email-change mail until the hour ends. Only the per-client and per-mailbox
  limits above bound this. Keeping anonymous requests to a part of the
  budget is deliberately left for a later change.
- Anyone can use up one address's 5 messages for the hour, after which that
  address gets no sign-up or reset mail until the hour ends. Its owner can
  still sign in with a password, Google or SSO. Without this limit the same
  person could already keep voiding that address's reset links by asking for
  new ones.
- Signed-in users changing their address are limited only by Auth, which
  sends one such message per account per minute at most.
- Each backend process keeps its own per-client and per-mailbox counts, so
  with several processes (or on serverless hosting such as Vercel or
  Cloudflare, every instance) the limits apply per process.

On an existing Compose deployment, recreate `auth`, `gateway` and `backend`
(the command above) to pick these up.

**Hosted Supabase.** The repository cannot set the project's limit. Under
**Authentication > Rate Limits**, "Rate limit for sending emails" is the same
single budget; size it to your traffic (Supabase's built-in mail service
allows only a few messages an hour, so set up your own SMTP for production).
Mike's per-client and per-mailbox limits apply to its own sign-up and reset
routes there too. The project's own `/auth/v1/recover`, `/auth/v1/otp` and
`/auth/v1/resend` endpoints are outside them, covered only by the project's
per-IP limits; with the project URL and the publishable key anyone can call
them, which is another reason to keep that key on the server.

## Google authentication

This is for Supabase Auth. For the built-in sign-in see
[Google](plain-postgres.md#google) there.

Create a **Web application** OAuth client in Google Auth Platform. Its
authorized redirect URI is the Supabase Auth callback shown on the Google
provider page, not Mike's frontend callback. For hosted Supabase it normally
has this form:

```text
https://<project-ref>.supabase.co/auth/v1/callback
```

Enable Google under **Supabase > Authentication > Providers**, then enter the
Google client ID and secret. In **Authentication > URL Configuration**, allow
both deployed Mike clients:

```text
https://your-mike.example/auth/callback
https://your-word-addin.example/oauth-dialog.html
```

The Word add-in completes authentication in an Office Dialog. The dialog gives
the task pane only an opaque, short-lived, single-use handoff ticket. The task
pane redeems it through the same-origin add-in proxy, and the backend writes its
HttpOnly cookie. No Supabase access or refresh token enters add-in JavaScript or
OfficeRuntime storage. The add-in also does not retain Google's provider access
token or request Google Drive or Gmail access.

## Disposable email addresses

Email and password sign-up refuses addresses at disposable (throwaway) email
services. `POST /auth/signup` answers an address on the list with
`400 disposable_email`, and the sign-up page asks for an address the person
will keep. A subdomain of a listed domain counts as listed. There is no
setting to turn this off.

The list is the community
[disposable-email-domains](https://github.com/disposable-email-domains/disposable-email-domains)
blocklist (CC0 1.0), pinned to one commit in
`backend/src/lib/disposableEmailDomains.ts`. Refresh it with
`node scripts/update-disposable-email-domains.mjs <commit-sha>` and review the
diff: a domain added upstream is one people can no longer sign up with. What
it does not cover:

- Accounts made on a first Google or SSO sign-in; those
  addresses come from Google or your identity provider.
- Sign-up sent straight to Supabase Auth (GoTrue) with the project's keys,
  rather than through Mike.
- Existing accounts, and a later change of address.
- New throwaway services not yet listed, and aliases of real mailboxes
  (`name+tag@gmail.com`).

## Enterprise SSO (SAML)

This is for Supabase Auth. For the built-in sign-in see
[Company logins](plain-postgres.md#company-logins).

Self-hosted Mike can use SAML providers registered in Supabase Auth (GoTrue),
including Okta, Microsoft Entra ID, and Google Workspace SAML. The login page
offers an SSO entry point; the backend permits the flow only when SSO is
enabled. The existing email/password and Google methods remain available; this
feature does not enforce SSO-only access.

### Configure GoTrue

For the Compose GoTrue service, uncomment the SAML environment entries in
`docker-compose.yml`. Set `GOTRUE_SAML_ENABLED=true`, provide
`GOTRUE_SAML_PRIVATE_KEY`, and set `GOTRUE_SAML_EXTERNAL_URL` to the public Auth
base URL, for example `https://auth.example.com/auth/v1`. The `/auth/v1` suffix
is required behind the Compose gateway: GoTrue appends `/sso/saml/acs` and
`/sso/saml/metadata` to this base. Keep `SUPABASE_PUBLIC_URL` as the gateway
origin. Configure these values in the root Compose `.env` or shell environment;
`backend/.env` is loaded by the backend service, not the Auth service.

The pinned GoTrue version expects a standard base64-encoded **PKCS#1 DER RSA
private key** (at least 2048 bits), not PEM or PKCS#8. With OpenSSL 3:

```bash
umask 077
openssl genrsa -traditional -out saml-private.pem 2048
openssl rsa -in saml-private.pem -traditional -outform DER -out saml-private.der
openssl base64 -A -in saml-private.der -out saml-private.base64
```

Put the base64 file's contents in `GOTRUE_SAML_PRIVATE_KEY` using your deployment
secret store. Keep the key stable across restarts and replicas; rotating it
requires updating the IdP's trust configuration. Keep all key files outside the
repository. Restart the Auth service after configuring SAML.

In GoTrue, set `GOTRUE_SITE_URL` to the deployed frontend origin and restrict
`GOTRUE_URI_ALLOW_LIST` to the frontend's `/auth/callback` URL (plus existing
required callbacks). Replace the permissive local Compose allowlist for a
public deployment. For hosted Supabase, use its SAML provider setup and URL
configuration instead of configuring GoTrue container variables.

### Register an identity provider

Import the service provider metadata from:

```text
https://auth.example.com/auth/v1/sso/saml/metadata
```

Use its entity ID/audience and assertion consumer service (ACS) URL in your
IdP. The ACS is `https://auth.example.com/auth/v1/sso/saml/acs`, not Mike's
frontend callback. Configure the IdP to supply an email attribute and assign
the intended users or groups to the application.

For example, create a SAML 2.0 application in Okta, set its Single sign-on URL
to the ACS and Audience URI to the metadata entity ID, and add an `email`
attribute containing the user's email. Obtain the IdP metadata URL. Entra ID
enterprise applications and Google Workspace custom SAML applications use the
same service provider metadata; export their IdP metadata XML if they do not
provide a publicly fetchable HTTPS metadata URL.

Register the provider through GoTrue's admin API. Replace these placeholders;
the bearer token must be an administrative `service_role` JWT
(`SUPABASE_SECRET_KEY` in the compose-root `.env` on the bundled stack), never
a browser credential:

```bash
curl --fail-with-body --request POST \
  'https://auth.example.com/auth/v1/admin/sso/providers' \
  --header 'Authorization: Bearer <SERVICE_ROLE_JWT>' \
  --header 'apikey: <SERVICE_ROLE_JWT>' \
  --header 'Content-Type: application/json' \
  --data '{
    "type": "saml",
    "metadata_url": "https://idp.example.com/app/metadata",
    "domains": ["example.com"],
    "attribute_mapping": {"keys": {"email": {"name": "email"}}}
  }'
```

Use `metadata_xml` instead of `metadata_url` when importing XML. Match the
attribute mapping to the IdP's actual attribute name. The `domains` field maps
an exact domain to this provider; add all domains your users will enter. List
providers with `GET /auth/v1/admin/sso/providers`; use
`PUT /auth/v1/admin/sso/providers/<provider-id>` to update an existing provider
instead of repeating creation. Keep admin access restricted.

### Enable Mike and verify sign-in

Set these in `backend/.env` (or the backend service environment), then restart
the backend. No frontend rebuild is needed:

```dotenv
SSO_ENABLED=true
SSO_ALLOWED_DOMAINS=example.com
```

`SSO_ENABLED` defaults to false and enables only with `true` (case-insensitive).
The SSO screen asks for a company email and uses its normalized domain to find
the matching provider; the email itself is not sent to GoTrue during provider
discovery. `SSO_ALLOWED_DOMAINS` is an optional comma-separated list of exact
domains. Use DNS names, or punycode for international domains, without URLs or
wildcards. Invalid domain settings fail closed. Omitting the allowlist permits
any domain registered in GoTrue.
The allowlist controls Mike's sign-in initiation, not account authorization or
direct access to GoTrue; enforce membership and access policy at the IdP and
Auth service.

Mike calls GoTrue's `/sso` API using the server-side Supabase SDK, which sends
`skip_http_redirect: true` and a PKCE challenge. After IdP authentication,
GoTrue redirects to Mike's existing `/auth/callback`; the backend exchanges
the code using its HttpOnly verifier cookie and establishes the normal session.
Start sign-in from Mike in the same browser; IdP-initiated flows are outside
this integration. The Word add-in's existing authentication remains unchanged.

Before inviting users, verify the metadata contains the public ACS URL, try
both an assigned and an unassigned IdP user, confirm return to onboarding or
the app, and confirm logout and an unapproved domain behave as expected. SAML
identities can be separate accounts from existing email/Google identities; do
not assume matching emails link accounts or transfer project access.

Cloudflare Access or IAP in front of Mike is complementary perimeter access
control. It does not establish Mike's Supabase session and is not a substitute
for this SAML integration. Ensure the IdP/browser can reach the required SAML
endpoints through any perimeter controls.

References: [Supabase signInWithSSO](https://supabase.com/docs/reference/javascript/auth-signinwithsso),
[GoTrue SSO API](https://github.com/supabase/auth/blob/v2.189.0/internal/api/sso.go),
[SAML configuration](https://github.com/supabase/auth/blob/v2.189.0/internal/conf/saml.go),
and [provider administration](https://github.com/supabase/auth/blob/v2.189.0/internal/api/ssoadmin.go).

## Install and run

### Running the published images

Every push to `main` and every `v*` tag builds the backend and web-app images
once in CI and publishes them to GitHub Container Registry
(`.github/workflows/publish-images.yml`):

| Image | Tags |
| --- | --- |
| `ghcr.io/open-legal-products/mike-backend` | `<version>`, `latest` (releases); `<version>-dev.<run>`, `main` (every commit on main) |
| `ghcr.io/open-legal-products/mike-frontend` | same |

Pin a version in the compose-root `.env` and pull instead of building. The
default tag is the version in `/VERSION` of the checkout you run compose from,
so images and the database migrations they apply always belong together:

```bash
MIKE_IMAGE_TAG=2.4.0
docker compose pull
docker compose up --no-build -d
```

A checkout that is newer than its `VERSION` can need a newer image than that
release: `docker compose up --build`. `db-roles` says so on a new install whose
image cannot connect to Postgres directly.

The images are only part of a release. `docker-compose.yml`,
`supabase/gateway.conf` and `supabase/verify_backoff.js` are read from the
checkout you run Compose in, and they hold the Auth gateway's rules, including
its security fixes. Changing `MIKE_IMAGE_TAG` alone leaves them as they were:
update the whole checkout to the same release first (`git pull`, or `git checkout
v<version>`), then pull and start as above. Afterwards confirm the gateway is
running the current rules; its public listener must refuse a password:

```bash
curl -s -o /dev/null -w '%{http_code}\n' -X POST \
  "$SUPABASE_PUBLIC_URL/auth/v1/token?grant_type=password"   # expect 404
```

The backend makes the same check each time it starts on the bundled stack
(`SUPABASE_URL` is `http://gateway:8001`, or `http://gateway:8000` as in
2.1.0): it asks the gateway's public listener, from inside the Compose
network, for that path. If Auth answers, the gateway is on old rules, and the
backend says so in its log at every start (`docker compose logs backend |
grep "old rules"`). It still starts, so an upgrade that changed only the
image tag keeps working as it did; it is not patched until the checkout is
updated. `AUTH_GATEWAY_GUARD` changes that:

| Value | A gateway on old rules |
| --- | --- |
| unset | is reported at every start; the backend runs |
| `enforce` | stops the backend, at start or when a later check finds it |
| `off` | is not checked for |

An answer that is neither the gateway's 404 nor Auth's (a proxy's own 403, a
gateway that is still starting) proves nothing: the backend warns, starts, and
keeps asking until it gets one.

What you get that a local build does not: Sentry source maps for exactly
these bundles, so browser errors are readable, and the release
`mike@<version>+<sha12>` on every event (see
[observability.md](observability.md#releases)). `latest` and `main` are
convenience tags for trying things out; production deployments pin a version,
and a published version is never rebuilt (a fix is a new patch version).
`docker compose up --build` still builds from the checkout for development and
for anyone who patches the code; those images report as `mike@<version>`
from the checked-out `VERSION`, with no commit unless you pass `GIT_SHA`. A local build reuses whatever
Node image Docker has cached, and an old cached base can be older than
the Node 22.24 the images need; run `docker compose build --pull` before `up` to
refresh it. The backend image
refuses a too-old base at `npm ci` (`EBADENGINE` / `notsup`) rather than
building an image that crashes at boot. The Word add-in image is not published:
its production build bakes in the deployment's web-app URL, so build it as
described under [Building the Word add-in image](#building-the-word-add-in-image).

`db-init` (schema and migrations) runs from the backend image rather than from
files in the checkout, so pulling a newer image and running `docker compose up`
applies that image's migrations. Forks publish to their own namespace: set
`MIKE_IMAGE_REPO=ghcr.io/<owner>` to run a fork's images. Only `linux/amd64`
is published; other architectures build from source. Disconnected sites can
`docker pull` by digest on a connected machine, `docker save`/`docker load`,
and run with `SENTRY_DISABLED=true`.

Install dependencies:

```bash
npm install --prefix backend
npm install --prefix frontend
npm install --prefix word-addin
```

For development, start the packages in separate terminals:

```bash
npm run dev --prefix backend
```

```bash
npm run dev --prefix frontend
```

For production, build both packages and run their `start` scripts through your
process manager or deployment platform:

```bash
npm run build --prefix backend
npm run build --prefix frontend
```

If port 3001 (or `PORT`) is already taken, for example by the Docker Compose
backend, the backend reports the bind failure and exits instead of starting
without a listener.

### Running the backend image

The image runs as the unprivileged user `mike-backend` (uid 10002), not root;
see "The parser's own user" for what the container runtime must allow.
Anything the backend writes to must be writable by uid 10002: a
`STORAGE_FS_ROOT` or `RAW_LLM_STREAM_LOG_DIR` bind mount or volume that an
older, root-run image wrote needs `chown -R 10002:10002` once.

The backend image sets `NODE_ENV=production`, so it refuses to start unless
`FRONTEND_URL` and `API_PUBLIC_URL` are set to `https` URLs (and
`WORD_ADDIN_URL`, when set, is too). That default is deliberate: an image
deployed without `NODE_ENV` must not quietly issue non-`Secure` cookies.
Docker Compose overrides it with `NODE_ENV=development` and local `http` URLs,
which is why `docker compose up` works without TLS.

The image contains no `.env` file. Pass the backend environment explicitly:

```bash
docker build -t mike-backend -f backend/Dockerfile .
docker run --rm -p 3001:3001 --env-file backend/.env \
  -e NODE_ENV=production \
  -e FRONTEND_URL=https://app.example.com \
  -e API_PUBLIC_URL=https://app.example.com/api \
  mike-backend
```

To try the image on your own machine over plain `http`, pass
`-e NODE_ENV=development` with `http://localhost` URLs instead. When required
settings are missing, the fatal startup message lists each variable and
repeats this choice.

### Building the Word add-in image

The repository includes Dockerfiles for the backend, frontend, and Word add-in.
The add-in image is not published (see "Running the published images"): its
production build bakes the deployment's public URLs into the static bundle, so
build it yourself, with its private backend origin supplied only at runtime.
Pass `MIKE_VERSION=$(cat VERSION)` and `GIT_SHA=$(git rev-parse HEAD)` as
build arguments too so its Sentry events carry the same release as the images
it runs beside ([observability.md](observability.md#releases)):

```bash
docker build -t mike-word-addin \
  --build-arg REACT_APP_WEB_APP_URL=https://app.example.com \
  --build-arg WORD_ADDIN_PUBLIC_URL=https://word.example.com \
  -f word-addin/Dockerfile .
docker run --rm -p 3200:3200 \
  -e WORD_ADDIN_BACKEND_ORIGIN=http://backend:3001 \
  mike-word-addin
```

Put an HTTPS ingress or reverse proxy in front of port 3200. The included host
serves `dist/` and streams `/api/*` to the backend while preserving cookies,
`Set-Cookie`, `Origin`, request bodies, and SSE responses.

## Background jobs and Redis

Mike runs durable background jobs (document conversion, tabular extraction,
audit recording, account deletion, storage cleanup, export builds) through one
of two interchangeable transports:

- **With Redis** (`REDIS_URL` set): jobs are delivered instantly through
  BullMQ, and tabular reviews stream live progress over Redis pub/sub. The
  bundled Docker Compose stack ships a Redis service and enables this by
  default for new installs.
- **Without Redis**: the same jobs run through a Postgres-backed queue
  (`db_jobs`, created by the schema/migrations) with a polling worker. No
  extra infrastructure is required — an existing deployment that upgrades in
  place keeps working with no configuration changes and no Redis. Progress
  streaming falls back to short database polls.

The transport is selected automatically; `QUEUE_DRIVER=postgres` forces the
database queue even when `REDIS_URL` is set.

Redis also holds the API's rate limit counts (the `RATE_LIMIT_*` settings) when
it is the selected transport. API replicas then share one budget per client, and
restarting or redeploying the API does not reset a limit somebody has reached,
including the ones on sign-in and verification codes. Keys start with
`mike:ratelimit:`, name clients by digest only, and expire with their window. If
Redis stops answering, each API process goes on from the last totals it knew and
counts only its own requests until Redis is back, when they are added up again:
requests are still served and still limited. With Redis, windows are cut from the
clock (a 15-minute window ends at :00, :15, :30 and :45), so API hosts need
reasonably synchronised clocks. Without
Redis, or with `QUEUE_DRIVER=postgres`, counting is always per process and starts
again on a restart, so run a single API replica or accept that each one adds its
own budget.

To lift a limit early, for example after somebody locked themselves out, delete
that limiter's counts while the API is stopped, as it remembers its own share of
them and would write it back (this clears the limit for everybody; with several
API replicas, stop them all):

```bash
docker compose stop backend
docker compose exec redis sh -c \
  "redis-cli --scan --pattern 'mike:ratelimit:auth-login-account:*' | xargs -r redis-cli del"
docker compose start backend
```

By default, workers run in a worker thread inside the backend process, so no
extra process management is needed. To run them on separate hardware, start
`bash scripts/run-role.sh worker node dist/worker.js` (any number of
instances — work is partitioned safely) and set `WORKERS_MODE=none` on the
API process. Each then holds only its own secrets
([Secrets by role](#secrets-by-role)). The compose file contains a
commented `worker` service demonstrating this.

### Document lifecycle migration

Apply `20260914_01_document_lifecycle.sql` before deploying the backend that uses
its version RPCs. Fresh installs include it in `backend/schema.sql`;
`backend/scripts/migrate.sh up` and Compose's `db-init` service apply it
during upgrades. Do not remove pending
`document.cleanup` jobs: they retain the object keys needed to finish erasure.
The migration makes both queue claim paths recover failed cleanup jobs, including
ones rejected by an older worker during rollout, and exhausted stale claims.
Keep failed cleanup rows as well as pending ones; upgraded workers reclaim them.

Backend and frontend Docker build contexts are now the repository root, so both
can compile against `packages/contracts`. For a manual backend image build use
`docker build -f backend/Dockerfile -t mike-backend .` from the root.

The frontend builds from `frontend/`, `packages/contracts`, `packages/ui` and
`packages/client`. Its runtime image ships the Next.js standalone server, traced
dependencies, static chunks and public assets. The add-in builds from
`word-addin/`, the same three packages and `frontend/public/icons`.

The frontend build type-checks `frontend/tsconfig.build.json`, which excludes test
files, so test fixtures and sibling applications never become build inputs. CI builds all three
images on every pull request (`.github/workflows/docker-images.yml`), so a
source change that reaches outside a build context fails before merge instead
of on the next fresh install. The same workflow scans each image for known
vulnerabilities in its system packages, on every build and once a day: a high
or critical finding that has a fix fails the job, and one without a fix is
listed in the run's summary for the decision `.github/grype.yaml` describes.

## Deployment safety

- Generate unique, high-entropy signing and encryption secrets.
- Use production Supabase credentials rather than the local demo values.
- Keep backend secrets out of `NEXT_PUBLIC_*` variables.
- Configure spending limits for model-provider keys where supported.
- Confirm LibreOffice is available to the backend and worker if document
  conversion is enabled. The backend Docker image and `backend/nixpacks.toml`
  install it; elsewhere the backend looks on `PATH`, in the usual Linux
  locations, and in `/Applications/LibreOffice.app` on macOS. Set
  `SOFFICE_BINARY_PATH` to the `soffice` executable for any other location.
  Without it, legacy `.doc` and `.ppt` uploads are kept without a PDF
  rendition and the worker logs `conversion_unavailable` once per upload;
  `.docx` and `.pptx` files do not use it.
- Confirm the backend can reach the object store with the configured `S3_*`
  credentials before accepting uploads. When it cannot, completing an upload
  answers 503 and the server log names the failing storage operation and the
  store's own error (for example `ECONNREFUSED`, `InvalidAccessKeyId`, or
  `NoSuchBucket`); clean-up deletes of temporary upload objects are reported
  once per upload as warnings.
- Review storage, logging, retention, and deletion behavior before processing
  confidential documents.

See [Safe local testing](safe-local-testing.md), the [security policy](../SECURITY.md),
and [Troubleshooting](troubleshooting.md) for related guidance.
