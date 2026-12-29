# Plain Postgres (prototype)

Mike's database normally runs on Supabase, or on Supabase's Postgres image. This
page covers running it on an ordinary Postgres server, without Supabase's
PostgREST in between. Sign-in still needs Supabase's auth service, GoTrue. It is a
prototype for local testing, not a supported way to deploy Mike.

What was tested is Postgres 17 with the `pgcrypto` and `pg_trgm` extensions, and
new databases only. Moving an existing Supabase database across has not been
tried.

`DB_DRIVER` decides what runs beside Postgres:

| `DB_DRIVER` | Needs |
| --- | --- |
| `supabase` (default) | A Supabase project, or its images |
| `postgres` | Postgres and GoTrue |

## Connection strings

| Variable | Connects as | Used for |
| --- | --- | --- |
| `DATABASE_URL` | the owner of the schema | Setup only: the prelude, `schema.sql`, `migrate.sh` |
| `MIKE_DATABASE_URL` | `mike_app` | Everything the running backend reads and writes |

The backend must not run as the owner, which can alter or drop any table, switch
row-level security off and rewrite the migration ledger. `mike_app` can read and
write rows and call functions. It still reaches all of Mike's data, so treat its
password like the Supabase secret key.

## Connect the backend directly

```bash
DB_DRIVER=postgres
MIKE_DATABASE_URL=postgres://mike_app:password@host:5432/mike
```

Sign-in still goes through GoTrue, so `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`
and `SUPABASE_SECRET_KEY` stay required. A worker process needs the first and the
last, and stops before it claims a job if `SUPABASE_URL` is missing or not a URL.
To go back to Supabase, set `DB_DRIVER=supabase`, or remove both settings; nothing
in the database differs between the two.

At startup the backend checks the role it connected as and stops, saying what to
do, if the role:

- is a superuser, or has `CREATEROLE`, `CREATEDB` or `REPLICATION`
- is one of Postgres's own roles (`pg_execute_server_program`,
  `pg_read_server_files`, `pg_write_server_files`, `pg_read_all_data` and
  whatever else starts with `pg_`)
- owns the database, the `public` schema, or any table, view or function in it
- is a member of a role to which one of these applies
- has `TRIGGER`, `TRUNCATE` or `REFERENCES` on any table, or may run a trigger
  function that acts as the owner: either way the role could have the owner run
  its code
- can create objects in `public` or in another schema on its `search_path`, which
  comes to the same
- can read or change the migration ledger, `schema_migrations`, or set a sequence
- would have rows hidden from it by row-level security
- has no `public` on its `search_path`, another schema ahead of it, or a time zone
  other than UTC
- cannot write: the server is a standby, or `default_transaction_read_only` is on

It checks the role the connection logged in as, not only the one it acts as, so
an owner's login with `?options=-c role=mike_app` on the URL is refused too. When
a privilege is what is wrong, `migrate.sh up` takes back what Mike's schema once
granted; what someone granted by hand has to be revoked by hand. Compose and
Vercel deployments [grant such privileges themselves](#compose-and-vercel).

A script that does not check at startup is stopped the same way before its first
statement. The check is of one connection, once: a privilege given to the role
later is noticed at the next start. `BYPASSRLS` taken from it is noticed at once.
Every connection has `row_security` off, which has Postgres refuse a query
(`42501`) that it would otherwise answer without the rows. A transaction pooler
can lose that setting, so behind one also run
`alter role mike_app set row_security = off`.

- **Connections.** Each process and each worker thread opens up to 10, when it
  first needs them. The default setup is one process with two worker threads, so
  up to 30. `MIKE_DATABASE_POOL_MAX` changes the 10.
- **Time limits.** Postgres cancels a statement after 60 seconds.
  `?statement_timeout=<ms>` on the URL changes that. The backend itself gives up
  on an answer 5 seconds after that, and closes the connection;
  `?query_timeout=<ms>` sets this limit on its own. It cannot be switched off,
  because nothing else ends the wait for a server that went silent.
- **TLS.** `?sslmode=verify-full` checks the server's certificate, and
  `sslrootcert=<file>` names a private authority. `require` checks it too, unlike
  in `psql`.
- **When Postgres goes away.** Requests fail with a 500 and background jobs wait,
  as on Supabase; both carry on when it is back, without a restart.
- **Migrations while it runs.** No restart is needed. Postgres converts what is
  written to the types the columns have at that moment, and a function that was
  replaced is not called until the backend has read its new signature. What
  Postgres does not object to can take a minute to be noticed: a new primary or
  foreign key, or a second function with the name and argument names of the
  first. Until then the first one is still called. After that the call is refused
  as ambiguous, as PostgREST refuses it once it has reloaded its schema.
- **Reads.** They run in a read-only transaction, as PostgREST runs them. A read
  whose connection is lost is repeated once; a write never is.
- **Poolers.** A request is one statement, or one transaction, so a transaction
  pooler should work, but none has been tested. If it refuses the timeout as a
  startup parameter, use `?statement_timeout=0` and set the limit on the role.
  The backend then gives up after 65 seconds unless `query_timeout` says
  otherwise.

`backend/src/lib/db/postgres/` is the driver
([Backend architecture](backend-architecture.md#the-postgres-driver)). To compare
it with Supabase's PostgREST on a throwaway stack, which takes under a minute:

```bash
npm run test:pg-direct --prefix backend
```

Where the two answer differently, the driver is the stricter one. It refuses
PostgREST features the backend does not use (aliases, casts, nested embeds,
`and()` groups) and a page size that is not a number. Text with a NUL character
matches nothing, where PostgREST cuts it off at the NUL. It says why a `head`
request failed. It gives no "Perhaps you meant" hint for a missing table or
function. When two values of a row do not fit their columns, it may name the
other one. Unlike hosted Supabase it does not cap a response at 1,000 rows;
Compose does not either.

## Roles

`backend/scripts/plain-postgres-prelude.sql` creates what Supabase's image would
have provided. On a new database run it first, then start GoTrue, whose own
migrations create `auth.users`, then load `schema.sql` and run `migrate.sh up`:
the order `scripts/pg-direct-stack.sh` follows. The prelude can be run again at any
time; its header lists the passwords it takes.

| Role | Logs in | Purpose |
| --- | --- | --- |
| `mike_app` | yes | The backend. Member of `service_role`, with its own `BYPASSRLS` |
| `service_role` | no | Holds every privilege the backend has; `schema.sql` and the migrations grant to it by name |
| `supabase_auth_admin` | yes | GoTrue. Owns the `auth` schema |
| `anon`, `authenticated` | no | Hold nothing; `schema.sql` revokes from them by name |
| `authenticator` | yes | PostgREST. Created only when its password is given |
| `postgres` | no, if the prelude creates it | One of GoTrue's migrations grants to this name |

- **Why `mike_app` needs `BYPASSRLS` itself.** Every table has row-level security
  on and no policies. Membership passes on `service_role`'s grants but not its
  `BYPASSRLS`; a member without the attribute sees no rows and cannot insert.
- **What `mike_app` cannot do:** create or alter objects, truncate a table, attach
  a trigger to one, read the `auth` schema, or read the migration ledger.
- **Later migrations.** Default privileges give `service_role` access to objects
  the owner creates later. They apply only to objects created by the role that
  ran the prelude, so use one owner for the prelude, `schema.sql` and
  `migrate.sh`. They are rows only.
- **The owner** is a superuser, or a role that owns the database and has
  `CREATEROLE` and `BYPASSRLS`. Postgres lets a role give out `BYPASSRLS` only if
  it has it, so a server whose administrator lacks the attribute cannot run the
  prelude.
- **Roles belong to the whole cluster.** Two Mike databases in one cluster share
  these roles and their passwords.

### Compose and Vercel

The [steps above](#roles) and `scripts/pg-direct-stack.sh` end with the
privileges the backend asks for. Two existing deployment scripts do not, because
they are made for Supabase's roles: `db-init` in `docker-compose.yml` and
`backend/scripts/vercel-start.sh` run `grant all privileges on all tables in schema
public to service_role` after the migrations, every time they start. `mike_app` is a
member of `service_role`, so that gives it `TRIGGER`, `TRUNCATE` and `REFERENCES`
and the migration ledger; the same grant on all sequences lets it set them. That
undoes `20261222_02_owner_rights_triggers.sql`, and has a backend with
`DB_DRIVER=postgres` refuse to start.

So prepare and migrate a database for `DB_DRIVER=postgres` with those steps, not
with these two scripts. On one they have touched, `migrate.sh up` does not
help, since the migration is already recorded. As the owner, run this, and again
each time one of them has run:

```sql
revoke trigger, truncate, references on all tables in schema public from service_role;
revoke all on public.schema_migrations from service_role;
revoke update on all sequences in schema public from service_role;
```

## Run the stack locally

No Docker. It needs Node, `curl`, `psql`, and the desktop app's bundled binaries
(`npm run local:fetch` in `desktop/`).

```bash
scripts/pg-direct-stack.sh up         # create it if needed, and start it
scripts/pg-direct-stack.sh status
scripts/pg-direct-stack.sh down       # stop it, keep the data
scripts/pg-direct-stack.sh reset      # stop it and delete the data

set -a; . .pg-direct/stack.env; set +a   # what the backend needs, in this shell
```

It starts Postgres, GoTrue, PostgREST and a small gateway on `127.0.0.1`, ports
24810 to 24813. The same database is then reachable through `supabase-js`
(`SUPABASE_URL`) and directly (`MIKE_DATABASE_URL`). `up --no-rest` leaves
PostgREST out. Accounts are confirmed without mail; there is no SMTP server.
`scripts/pg-direct-stack.sh --help` lists the settings.

The owner's connection is not in `stack.env`, which starts a backend. It is in
`owner.env` beside it: `DATABASE_URL` for migrations, and the `SUPABASE_TEST_*`
variables that point the stack suites at this stack. Load both to run them:

```bash
set -a; . .pg-direct/stack.env; . .pg-direct/owner.env; set +a
cd backend && npx vitest run src/__tests__/integration/*.supabase.test.ts
```

Those suites use the driver `DB_DRIVER` names, as the backend does. A backend
started from the same shell drops the owner's connection under every one of
those names (`backend/src/lib/roleSecrets.ts`).

`bash scripts/pg-direct-stack.test.sh` proves the setup end to end on a throwaway
data directory in about half a minute.

## Prove the backend on it

Each of these starts a stack of its own and deletes it. They need the backend
built first (`npm run build --prefix backend`), except the first, and every one
runs both drivers or takes `-- --driver=supabase` for comparison.

| Command | What it runs |
| --- | --- |
| `npm run test:pg-direct:stack --prefix backend` | Every database-backed suite |
| `npm run test:pg-direct:worker --prefix backend` | Two worker processes: retries, a killed worker, a database outage, deleting an account |
| `npm run test:pg-direct:api --prefix backend` | Every route of the API, comparing the two drivers' answers |
| `npm run test:e2e:pg-direct` | The Playwright suite, against the built web app |
| `npm run bench:pg-direct --prefix backend` | Response times on both drivers |
