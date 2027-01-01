# Plain Postgres and the built-in sign-in

Mike's data is in a Postgres database. The backend reaches it in one of two ways,
which it calls drivers:

- **`postgres`, a direct connection.** What a new Docker Compose install gets, and
  what the desktop app runs on. The database can be an ordinary Postgres server.
- **`supabase`, through Supabase's data API** (PostgREST). What every install from
  before the direct connection has, and keeps: a managed Supabase project, an
  older Compose install, Vercel. It stays supported.

Sign-in is a separate choice, `AUTH_DRIVER`. A new Compose install has the
[built-in sign-in](#built-in-sign-in), which is Better Auth inside the backend, and
runs nothing of Supabase's. Installs from before have Supabase Auth (GoTrue), and
keep it.

## Which driver runs

An install that sets nothing new stays on Supabase. `MIKE_DATABASE_URL` is what
tells a new one apart: no install from before the direct connection has it.

| `DB_DRIVER` | `MIKE_DATABASE_URL` | Driver |
| --- | --- | --- |
| not set | not set | `supabase`, as before |
| not set | a Postgres URL | `postgres` |
| `supabase` | anything | `supabase`; the URL is not used |
| `postgres` | a Postgres URL | `postgres` |
| `postgres` | not set | Does not start, and names `MIKE_DATABASE_URL` |
| not set, or `postgres` | not a Postgres URL | Does not start, and names `MIKE_DATABASE_URL` |
| anything else | anything | Does not start, and names `DB_DRIVER` |

Empty and blank count as not set. No other variable plays a part: `SUPABASE_URL`
and its keys are for sign-in as well, and `DATABASE_URL` is the owner's connection,
which older installs run their migrations with. The backend never falls back from
one driver to the other. To go back to Supabase, set `DB_DRIVER=supabase` or remove
both settings: with the URL still there, removing `DB_DRIVER` alone does not do it.
On Docker Compose neither is yours to set: Compose makes the URL from
[its own settings](#docker-compose), and a `DB_DRIVER` in `.env` or `backend/.env`
does nothing.
The API, the worker and the skill sync each say at
startup what they use:

```text
[startup] Database driver: postgres (MIKE_DATABASE_URL is set)
```

`AUTH_DRIVER` is never guessed: it is `supabase` unless it says `builtin`, which
also needs the direct connection.

`DB_ACCESS_MODE=user`, where the API reaches the database as the signed-in user
instead of as `mike_app`, works here too, with either sign-in. A request's
statements then run on a second login, `mike_user`, which bypasses nothing: the
database is handed the caller's own credential with every statement, looks its
session up itself, and row-level security decides what comes back.
[Acting as the signed-in user](deployment.md#on-plain-postgres-db_driverpostgres)
has the whole of it, what the login can and cannot do, and what the mode's
migrations change while it is off: nothing that anyone can see. With the
built-in sign-in, the sign-in routes can then run as a process of their own,
so that the API holds neither the login to the accounts nor the session
secret: [Sign-in as its own process](deployment.md#sign-in-as-its-own-process).

## What has been tested

Postgres 17 with the `pgcrypto` and `pg_trgm` extensions. On ordinary Postgres:
every database-backed suite, the answers of every API route compared between the two
drivers, and the browser suite. On Supabase's image: a Compose install made with
release 2.3.0 and upgraded, which goes on through the data API.

What has not:

- **Google itself, Okta, Microsoft Entra and Google Workspace.** Google sign-in was tested
  against a stand-in written from its specification, and company logins against that, a
  real Keycloak and Mock SAML.
- **A pooler in transaction mode**, such as PgBouncer or Supabase's on port 6543.
- **TLS to a real server.** The settings below are the `pg` package's.
- **Managed Postgres.** The backend's login needs `BYPASSRLS`, and a server whose
  administrator cannot give that out cannot run Mike this way ([Roles](#roles)).
- **Supabase's Postgres** with the direct connection, whether hosted or Compose's
  image. Leave those installs as they are.

Neither driver has Postgres separate one user's rows from another's. The backend
does that in its queries, on Supabase as well, where it uses the service-role key;
row-level security keeps every other login out.

## Docker Compose

### New installs

`.env.example` asks for plain Postgres, and `npm run setup:secrets` makes the
passwords. There is nothing to choose.

| In the root `.env` | |
| --- | --- |
| `MIKE_POSTGRES_IMAGE=postgres:17-trixie` | The database's image |
| `SUPABASE_REPLICAS=0` | None of Supabase's services |
| `MIKE_DB_OWNER_PASSWORD` | The owner, for setup and migrations. Only the database and its setup steps have it |
| `MIKE_DB_APP_PASSWORD`, `MIKE_DB_AUTH_PASSWORD`, `MIKE_DB_ACCOUNTS_PASSWORD` | The backend's [three logins](#three-logins). Compose makes the three URLs from them, and sets `AUTH_DRIVER` |
| `MIKE_DB_USER_PASSWORD` | Made by `npm run setup:secrets`. The password of `mike_user`, the login requests act on with [`MIKE_USER_MODE=1`](deployment.md#turning-it-on). The login is not created, and the backend is not given its URL, until that line is in `.env` |
| `MIKE_FIRST_RUN_SETUP=true` | The first visitor makes the [first account](#the-first-account) |
| `SMTP_HOST=mailpit` | [Mail](#mail) goes to the bundled catcher, which delivers none |
| `TRUST_PROXY_HOPS=1`, `BACKEND_BIND_ADDRESS=127.0.0.1` | Browsers reach the backend through the web app only ([Lockouts](#lockouts)) |

`AUTH_SESSION_SECRET` is in `backend/.env`, or in `.env` where there is no such file.
Keep it and `USER_API_KEYS_ENCRYPTION_SECRET` with your backups.

On every start `db-guard` compares these settings with what the volume holds,
`db-roles` creates the logins and the sign-in's tables, `db-init` installs the schema or applies what is
pending and opens the backend's login, and then the backend starts.

- **The backend's passwords can be changed** in `.env`, followed by
  `docker compose up -d`. The owner's is fixed when the database is created: change
  it in the database first (`alter role postgres password '...'`).
- **Keep the major version and the Debian release** of the image for the life of
  the data. Another major version cannot read it, and another Debian may sort text
  differently, which breaks indexes. Moving to another one means a
  [dump and a restore](#back-up-and-restore).
- **An upgrade closes the backend's login until its migrations are through**,
  because a new table can come with more rights than the backend may have. If one
  fails, the login stays closed, and a backend that was still running loses its
  data too, until a start gets through. `docker compose logs db-init` names the
  migration.

### Back up and restore

Use `pg_dumpall`. `pg_dump` leaves out the logins, so on an empty server it restores
the data without anybody's rights to it, and the backend refuses to start.

```bash
docker compose exec -T db pg_dumpall -U postgres -h 127.0.0.1 > mike.sql
```

Into a new install, with the old one's `.env` and `backend/.env`, before its first
full start:

```bash
docker compose up -d --wait db
# A new database answers on its own socket a moment before it does on the network.
until docker compose exec -T db pg_isready -q -h 127.0.0.1; do sleep 1; done
docker compose exec -T db psql -U postgres -h 127.0.0.1 < mike.sql
docker compose up -d
```

`role "postgres" already exists` is the one error to expect: `psql` goes on after an
error, so read what it printed before the last command. The file holds password
hashes and everybody's data: keep it as safe as the database. It does not hold the
uploaded files, which are in the object store.

### Installs from before

**Nothing changes, and there is nothing to do.** An `.env` without the settings
above goes on with Supabase's Postgres image, sign-in and data API, and the data
where it is. There is no supported way yet to move one, or its accounts, to what new
installs have. Do not copy the new lines
from `.env.example` into its `.env`.

If that happens all the same, or a new install loses its lines, `db-guard` stops
the start and says which lines to put right. No empty database is started beside
the full one, and no data is touched.

### Who is granted what

`service_role` is the role whose rights the backend has: through PostgREST, or as
`mike_app`, which is a member. `db-init` sets them after the migrations, on every
start.

| Install | On tables |
| --- | --- |
| Older, through the data API | Everything, as before |
| New | Reading and writing rows; nothing on the migration ledger |

The direct connection [refuses a login that has more](#what-the-backend-checks-at-startup).

## Connection strings

| Variable | Connects as | Used for |
| --- | --- | --- |
| `DATABASE_URL` | the owner of the schema | Setup only: the prelude, `schema.sql`, `migrate.sh`. Compose passes it to `db-roles` and `db-init` |
| `MIKE_DATABASE_URL` | `mike_app` | Everything the running backend reads and writes |

The [built-in sign-in](#three-logins) adds two, for what `mike_app` may not do.

The backend must not run as the owner, which can alter or drop any table, switch
row-level security off and rewrite the migration ledger. `mike_app` can read and
write rows and call functions. It still reaches all of Mike's
data, so treat its password like the Supabase secret key.

## Your own Postgres

Compose does all of this itself. For a server of your own with the built-in
sign-in, see [Prepare a database](#prepare-a-database). With Supabase Auth instead,
create the login and the schema first, in this order, with `DATABASE_URL` connecting
as the [owner](#roles):

1. `backend/scripts/plain-postgres-prelude.sql`, with the passwords of `mike_app` and
   of GoTrue's login
2. GoTrue, whose own migrations create its tables
3. `backend/schema.sql`
4. `backend/scripts/migrate.sh up`

Then set, for the backend, the worker and the skill sync:

```bash
MIKE_DATABASE_URL=postgres://mike_app:password@host:5432/mike
```

Sign-in goes through GoTrue, so set `AUTH_DRIVER=supabase`. `SUPABASE_URL`,
`SUPABASE_PUBLISHABLE_KEY` and `SUPABASE_SECRET_KEY` stay required. A worker process
needs the first and the last, and stops before it claims a job if `SUPABASE_URL` is
missing or not a URL.

### What the backend checks at startup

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
granted; what someone granted by hand has to be revoked by hand, and
`backend/scripts/vercel-start.sh` [grants such privileges itself](#a-database-that-supabases-deployment-scripts-have-touched).

A script that does not check at startup is stopped the same way before its first
statement. The check is of one connection, once: a privilege given to the role
later is noticed at the next start. `BYPASSRLS` taken from it is noticed at once.
Every connection has `row_security` off, which has Postgres refuse a query
(`42501`) that it would otherwise answer without the rows. A transaction pooler
can lose that setting, so behind one also run
`alter role mike_app set row_security = off`.

With the built-in sign-in it also [checks what each login can do to the
accounts](#three-logins).

### Settings and behaviour

- **Connections.** Each process and each worker thread opens up to 10, when it
  first needs them. The default setup is one process with two worker threads, so
  up to 30. `MIKE_DATABASE_POOL_MAX` changes the 10. The built-in sign-in adds as
  many again for the API process, and 2 for each process and thread: up to 46.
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
matches nothing, where PostgREST cuts it off at the NUL. An update or a delete
without a filter is refused before it reaches Postgres (`21000`, "requires a WHERE
clause"), as Supabase's own Postgres refuses it; on a server without that
extension PostgREST would write every row. It says why a `head`
request failed. It gives no "Perhaps you meant" hint for a missing table or
function. When two values of a row do not fit their columns, it may name the
other one. Unlike hosted Supabase it does not cap a response at 1,000 rows;
Compose does not either.

## Built-in sign-in

With `AUTH_DRIVER=builtin` the backend keeps accounts, sessions and authenticator
apps itself, in the same Postgres. Nothing else runs. It is what a new
[Compose install](#new-installs) has, with everything in this section set already. The work is done by
[Better Auth](https://better-auth.com), an open source library (MIT) inside the
backend. Mike's own routes call it, and none of its HTTP endpoints is served.

```bash
DB_DRIVER=postgres
AUTH_DRIVER=builtin
MIKE_DATABASE_URL=postgres://mike_app:password@host:5432/mike
MIKE_AUTH_DATABASE_URL=postgres://mike_auth:another@host:5432/mike
MIKE_ACCOUNTS_DATABASE_URL=postgres://mike_accounts:a-third@host:5432/mike
AUTH_SESSION_SECRET=...              # openssl rand -hex 32
USER_API_KEYS_ENCRYPTION_SECRET=...  # openssl rand -hex 32, a different one
```

The other settings are the usual ones. No `SUPABASE_*` value is needed, unless
`STORAGE_DRIVER=supabase` keeps files there. The browser talks to the web app,
which passes `/api` on to the backend (`API_BASE_URL`), and the backend talks to
Postgres. There is no gateway and no public address for sign-in.

It does no more than it can do safely. Whether an address belongs to the person who
types it only a link mailed there can show. So what depends on that needs a [mail
server](#mail); without one, whoever runs the deployment creates the accounts.

| | |
| --- | --- |
| Always works | Login, logout, "log out everywhere", bearer tokens. Changing one's password, which ends one's other sessions. Authenticator apps, and asking for a code at login. Profile, settings, export, deleting one's account |
| Works with a mail server | Sign-up, a forgotten password, changing one's email address. Without one: a 403 with `signup_disabled` or `email_links_unavailable` |
| Works once it is set up | [Google](#google), in the web app and in Word. [Company logins](#company-logins) (SAML), in the web app. The [first account](#the-first-account) on `/setup` |

The web app does not offer what is not set up.

The Word add-in cannot ask for an authenticator's code, with this sign-in or with
Supabase's. An account that wants one at every login gets past its login page with
the password alone, and is then refused everything else there
(`mfa_verification_required`). It works in the web app only.

### Three logins

What signs people in can sign in as anyone, so the processes that never do that
do not have it.

| Variable | Connects as | May | Given to |
| --- | --- | --- | --- |
| `MIKE_DATABASE_URL` | `mike_app` | Read and write Mike's own data | API, worker, skill sync |
| `MIKE_AUTH_DATABASE_URL` | `mike_auth` | Read and write the rows of the `auth` tables: accounts, password hashes, sessions, links, authenticators. Not delete an account | API |
| `MIKE_ACCOUNTS_DATABASE_URL` | `mike_accounts` | Find one account by its id, record that its deletion was asked for, and then delete it | API, worker |

Each is allowed what its job takes and nothing else: `mike_app` and `mike_accounts`
cannot read or write the tables of the `auth` schema, and `mike_auth` and `mike_accounts` can
read none of Mike's data. `backend/scripts/run-role.sh` gives each process only
its own ([Secrets by role](deployment.md#secrets-by-role)). With the default
`WORKERS_MODE=thread` jobs run in the API's process, which holds all three; run
the worker separately to keep `mike_auth` away from it.

At startup the API and the worker check each login they were given, and the skill
sync checks `mike_app`. They stop if one:

- can use the `auth` schema, or has any privilege on a table or column in it. For
  `mike_auth`: has more there than its job takes, or less
- may run a function of the sign-in that is not for its job, or may not run one that is
- is `mike_auth` or `mike_accounts` and can also reach Mike's own data: through
  `service_role`, a table, or a function that acts as the owner
- reaches another database than `mike_app` does

It counts what the login was granted itself, what everyone was, and what any role
it is a member of was. They also stop if `user_profiles.mfa_on_login` is missing,
because a request that cannot find out whether a code is needed is refused.

**One database.** Two URLs that lead to different databases would delete the data
of one and the accounts of the other. Comparing names would not show it: a copy of
a database has the same ones. So one login takes a lock that Postgres keeps per
database, and the other has to see it. A restored copy is refused as well. A
standby shows the same locks for the same database, and is refused because it
takes no writes: point all three URLs at the primary. This is looked at once, at
startup, so after a failover the URLs have to lead to the new primary.

**Deleting an account.** Jobs wait in a table `mike_app` can write, so a job alone
does not have an account deleted. The API records the request through
`mike_accounts`, in a table no login can write, and the worker looks for that
record, for the same account and the same job, before it touches anything. A job
without one fails for good with "This job is not a deletion the account asked
for". What was shared with the account goes by its address, which the worker takes
from the account and not from the job, and only while there is an account: a job
that is run again after that leaves the address alone, because somebody else may
have it by then.

### Prepare a database

A new, empty one, with `DATABASE_URL` connecting as the
[owner](#roles) for all four steps:

```bash
cd backend
APP_PASSWORD=$(openssl rand -hex 24)        # mike_app's, for MIKE_DATABASE_URL
AUTH_PASSWORD=$(openssl rand -hex 24)       # mike_auth's, for MIKE_AUTH_DATABASE_URL
ACCOUNTS_PASSWORD=$(openssl rand -hex 24)   # mike_accounts', for MIKE_ACCOUNTS_DATABASE_URL
{ printf "\\set mike_app_password '%s'\n" "$APP_PASSWORD"
  printf "\\set mike_auth_password '%s'\n" "$AUTH_PASSWORD"
  printf "\\set mike_accounts_password '%s'\n" "$ACCOUNTS_PASSWORD"
  cat scripts/plain-postgres-prelude.sql; } |
  psql "$DATABASE_URL" -v auth_driver=builtin
psql "$DATABASE_URL" -f scripts/builtin-auth.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f schema.sql
bash scripts/migrate.sh up
```

`backend/scripts/compose-db-roles.sh` and `db-init` in `docker-compose.yml` do the
same for Compose. A database belongs to one kind of sign-in for good, because neither can read
the other's sessions, authenticators or password hashes. The SQL files refuse a
database the other one set up, and the backend refuses to start on it. There is
no way to move accounts between the two.

### The first account

With `MIKE_FIRST_RUN_SETUP=true`, and while there is no account at all, the web app
opens on `/setup`, and whoever is there first makes one, without a mailed link. Do it
as soon as Mike is up. Of several who try at once one succeeds. The account has no
rights over later ones, and its address counts as confirmed, because nothing could
have been shared with it yet.

Whoever reaches `/setup` before you gets that account, with any address they type,
and can use the model keys of `backend/.env`. Keep a new install off the internet
until you have yours. If `/setup` is gone when you first open it, somebody else was
there: `npm run stack:down -- --purge`, and begin again. Afterwards empty
`MIKE_FIRST_RUN_SETUP` in the root `.env`, because `/setup` opens again if the last
account is ever deleted. Under Compose the root `.env` wins over `backend/.env`, for
this and for `AUTH_SIGNUP_DISABLED`.

Later accounts sign up by email or with Google, come from a company login, or are
[made by you](#accounts). `AUTH_SIGNUP_DISABLED=true` closes the first two, and leaves
password resets, company logins and everybody's existing account as they are.

### Google

1. Create a **Web application** OAuth client in Google Auth Platform. Its authorized
   redirect URI is `<API_PUBLIC_URL>/auth/callback/google`, for example
   `http://localhost:3000/api/auth/callback/google` or
   `https://mike.example.com/api/auth/callback/google`.
2. Give the backend `GOOGLE_SIGN_IN_OAUTH_CLIENT_ID` and
   `GOOGLE_SIGN_IN_OAUTH_CLIENT_SECRET`, and start it again.

The client is for signing in only: the Drive and Gmail connectors have
[another](google-workspace.md). Mike asks Google for the address and the name, and
keeps none of Google's tokens.

For Word, also set `WORD_ADDIN_URL` and `AUTH_HANDOFF_ENCRYPTION_SECRET`
([Word add-in](word-addin-development.md)). Google needs no second address for it.

Somebody who signs in with Google and has an account at that address gets into that
account, if its address is confirmed. An unconfirmed one is somebody's whose mailbox
nobody has checked, so Google does not open it: `confirm` it first. An authenticator
is asked for after Google as after a password. Where there is no password to ask for,
choosing one or adding an authenticator takes a sign-in from the last 15 minutes.

### Company logins

A company's own SAML 2.0 login (Okta, Microsoft Entra ID, Google Workspace) signs in
the people at its domains. Set `SSO_ENABLED=true` for the backend, and add the company
with the metadata its administrator gives you:

```bash
# Docker Compose
docker compose run --rm -T auth-admin sso-add firm.example --metadata - < metadata.xml
# elsewhere, with DATABASE_URL (the owner's) and API_PUBLIC_URL set
npm run auth:admin --prefix backend -- sso-add firm.example --metadata metadata.xml
```

Several domains are separated by commas. It prints what the administrator has to enter
in return: the entity ID, which is also the address of Mike's metadata for that
company, and the address answers are sent to. The name ID must be the
person's email address, or name the attribute that has it with `--email-attribute`.
The same command again replaces the login, for example when its certificate changes:
Mike does not fetch the metadata again by itself. `sso-list` shows them, and
`sso-remove` takes one away and ends its people's sessions.

- **You give a company every account at its domains.** Whoever runs its login can sign
  in as anybody there whose address is confirmed. Add only domains the company owns. An
  address outside them is refused, whatever the login says.
- **`SSO_ALLOWED_DOMAINS`**, separated by commas, narrows down which domains may use
  it. Empty, all that were added.
- **People start in Mike**, with "SSO" on the login page. A tile in the company's own
  portal does not work, because Mike takes only answers to a question it asked.
- **The assertion has to be signed**, with SHA-256 or better. Encrypted assertions are
  not supported. Mike does not sign its own requests, so switch that requirement off
  for Mike where the company's login has it (in Keycloak, "Client signature required").
- **Leaving the company** does not end a session that is open. Use `sign-out`.
- **An account that only its company signs in to** takes no password, no Google and no
  other address. One that had a password or Google before keeps it.
- **An account that moves to another address** is no longer the company's to open,
  whoever is given the old address next.

### Mail

Give the backend a mail server, and people can make accounts, replace a forgotten
password and change their address themselves:

```bash
SMTP_HOST=smtp.example.com
SMTP_FROM="Mike <mike@example.com>"   # or just the address
SMTP_USER=...                         # both, or neither
SMTP_PASSWORD=...
SMTP_TLS=starttls                     # or implicit, or none
SMTP_PORT=                            # unless it is 587, 465 or 25, by SMTP_TLS
FRONTEND_URL=https://mike.example.com # where the links open
```

`starttls`, the default, refuses a server that offers no encryption. `none` is for a
server on the same machine or network, and never sends a password. The backend
checks the server's certificate; for one of your own authority, set
`NODE_EXTRA_CA_CERTS`. It does not start with half of these settings, and names the
one that is missing or wrong. To do without mail again, take `SMTP_HOST` and the
others out.

`SMTP_PASSWORD` goes to the API alone ([Secrets by role](deployment.md#secrets-by-role)),
which sends each message itself, right after it has answered. The worker cannot: a
job would have to carry the link through a table that `mike_app` can read. So a
message is tried once. If the server does not take it, the log says `a message was
not sent` with the server's code and no address, the same goes to Sentry as
`auth.mail_failed`, and the person asks again. A link that arrived before goes on
working until a newer one has been taken by the server.

| | Sign-up | Forgotten password | New address |
| --- | --- | --- | --- |
| Mailed to | The address typed. If it has an account: a notice, and no link | The account's address, if there is one. If nobody has confirmed that account: a notice, and no link | The new address. The old one gets a notice, without a link, and another when it has changed |
| The link works for | 24 hours | 1 hour | 1 hour |
| It opens a page that asks | For a password | For a new password | Whether to change it, in a browser that is logged in to that account |
| Then the account | Is confirmed and logged in there | Has the new password. Every session has ended, bearer tokens included, and nobody is logged in | Has the new address, confirmed. Its sessions go on |
| What was shared with an address | Opens, as soon as it is confirmed | Stays as it was. It also finishes a sign-up that was still waiting: the link went to that same mailbox | Goes along with an account whose old address was confirmed; what waits at the new one opens |
| An authenticator app | | Stays, and is asked for as before. Only `reset-mfa` removes it | Has to have been used in that session |

- **An account nobody has confirmed cannot log in** where there is mail, not even
  with the right password, and nothing opens for it. Whoever types that password is
  told to ask you.
- **A link never opens an account that is somebody's and unconfirmed**: one that you
  made, or that a person has used since before there was mail. Whoever reads the
  mailbox may not be who uses the account, so only you can say (`confirm`). A sign-up
  or a reset mails it a notice, and answers as for any other address. Somebody who is
  still logged in to it, and knows the password, can move it to an address they can
  confirm.
- **Before you add a mail server** to a deployment that had none, look for those
  accounts: `auth:admin -- list --unconfirmed`. The people using them cannot log in
  again until you `confirm` each, or give it the right address with `set-email
  --confirmed`. The backend's log says how many there are at every start.
- **A sign-up chooses no password.** The person who opens the link does. Until then
  the account has none and is nobody's (`list` says `signing up`), and gives the
  address up to anyone who proves it is theirs.
- **Nothing says who has an account.** A sign-up and a forgotten password are
  answered alike for every address, before the backend has looked. Asking for an
  address that another account has is answered as any other; only its mailbox is told.
- **A new address takes the current password** and, where there is one, the
  authenticator's code. A second request, a new password, a reset and most of the
  operator's commands call it off.
- **Sign-up is open to everybody** who can open the web app, except from
  [disposable addresses](deployment.md#disposable-email-addresses), unless you set
  `AUTH_SIGNUP_DISABLED=true`. A new account sees nothing of
  anybody's until something is shared with its address.

How often mail can be asked for is counted by each instance of the backend:

| Limit | Default | Variable |
| --- | --- | --- |
| Per network, for everything mailed, changes of address included | 10 per hour | `RATE_LIMIT_AUTH_EMAIL_MAX`, `RATE_LIMIT_AUTH_EMAIL_WINDOW_HOURS` |
| Per address, for sign-ups and resets together | 5 per hour | `RATE_LIMIT_AUTH_MAIL_RECIPIENT_MAX_PER_HOUR` |

Sign-ups for the `+tag` addresses of one mailbox count together, apart from the
address without one. A stranger can use up an address's five. That does not lock its
owner out, because no link lives for less than the hour they are counted in: the last
one mailed still works. Links that are wrong or used count against nobody. There is no
limit for the whole deployment, which your mail provider's would be.

**On Compose**, the bundled Mailpit catches the mail and delivers none
(`http://localhost:8025`). Before anybody else uses Mike, put your own server in the
`SMTP_*` lines of the root `.env`, and run `docker compose up -d`.

### Upgrade a database

When the backend says at startup that it needs another version of
`builtin-auth.sql`: stop the backend, run the prelude and `builtin-auth.sql` again, in
that order and as above, and then `scripts/migrate.sh up`. Compose does this on every start.

### Accounts

With the backend built (`npm run build --prefix backend`) and `DATABASE_URL` set
to the owner's connection:

```bash
npm run auth:admin --prefix backend -- create ada@example.com --confirmed --name "Ada"
npm run auth:admin --prefix backend -- set-password ada@example.com
npm run auth:admin --prefix backend            # shows every command
```

On Docker Compose it is a service of its own that only runs when asked, and has the
owner's connection already:

```bash
docker compose run --rm auth-admin list
docker compose run --rm auth-admin set-password ada@example.com
```

It asks for the password, or reads it from stdin; it is never an argument. Give
it to the person some safe way, and have them change it in Settings > Security.

This is how accounts are made without a [mail server](#mail). With one it works as
before, for an account that has to be there before its owner is, or for someone who
no longer gets the mail.

**`--confirmed` is a promise you make.** Projects, reviews and invitations shared
with an address open for the account that has it confirmed. Say it only when you
know the person reads that mail. An `--unconfirmed` account can log in and use
Mike, and gets nothing that was shared with its address until you `confirm` it. With
a mail server it cannot log in either until then, and no link confirms it.

**`unconfirm` closes what was shared, and does not undo what was done with it.** It
counts from the account's next request. An export, a playbook review or a playbook
import that it had already asked for carries the address with it, and opens what is
shared with that whenever it runs: a document that somebody changes while an export
waits is in it as it is by then. A finished export can be downloaded for 24 hours.
The account also stays logged in, and in the organizations it has joined. If
someone should not have had the address at all, run `sign-out` and `set-password`
as well, and remove them from the organizations.

With a mail server, `unconfirm` and then `sign-out` suspends an account: nobody can log
in to it, and nobody who reads the mailbox can reset its password, until you `confirm`
it. Without one, the account can still log in; change its password.

Only the owner's connection can list accounts, or confirm an address and set
someone's password without their mailbox. What a request to the backend can do
towards either takes a link that was mailed.

**`set-email` takes along what was shared with the old address only if that was
confirmed.** Otherwise it may have been meant for somebody else, and stays with
the old address.

**A confirmed address is only replaced by a confirmed one.** `set-email
--unconfirmed` refuses, and changes nothing, on an account whose address is
confirmed: what is shared with it would move to an address nobody has checked, and
stay there when the mistake is put right. Until you know the person reads mail at
the new address, the account keeps the old one, which they also go on logging in
with. An address that was never confirmed can be corrected as often as it takes.

**Sharing within an organization needs a confirmed address too.** A project, skill
or playbook can be given to a member by address only once that member's is
confirmed. Taking access away works either way.

### What protects it

- **Google and company logins.** An answer counts only in the browser that asked, once,
  and within minutes. Google's comes with PKCE, over a connection the backend opened
  itself. A company's has to be signed by the certificate you were given, for this
  Mike, for the question that was asked, and is accepted once.
- **Passwords** are hashed with scrypt in the backend, so Postgres and its logs
  never see one. An unknown address costs the same work as a wrong password and
  gets the same answer.
- **Sessions.** Every request looks its session up, so logging out, a new password or
  deleting the account ends it at once. A session unused for 30 days is over, and so is
  one that began 30 days ago, however much it is used: the person logs in again.
  `AUTH_SESSION_MAX_DAYS` changes the second. A new password or an authenticator's code
  begins a new session, and its 30 days.
- **What the database holds signs nobody in.** Better Auth would store a session's
  token as it is. Here the database gets an HMAC of it, and of every mailed link, under
  `AUTH_SESSION_SECRET`, which only the API has, or only the sign-in process where it
  runs [on its own](deployment.md#sign-in-as-its-own-process). Whoever reads the tables,
  or a backup, finds no token to use, and whoever can write there cannot make one up.
  Where requests act as their user (`DB_ACCESS_MODE=user`), the database's owner
  registers the same secret with the database (`migrate.sh session-secret`), which
  then seals the token a request brings and looks the result up: what the table holds
  is still worth nothing to anybody. The same command registers
  `AUTH_SESSION_MAX_DAYS`, and the database itself then finds no session older than
  that.
- **Changing how one logs in.** A new password, address or authenticator takes the
  current password, and the authenticator's code as well where there is one. A
  session alone, which someone may have copied, is not enough to take the account
  over. After 10 wrong passwords in 15 minutes the account gets no more tries there.
- **Logging out everywhere** takes the authenticator's code as well where there is
  one. Whoever only knows the password is still asked for it, and cannot log the
  owner out. They can log out themselves.
- **Copies.** Changing the password, or giving an authenticator's code, gives the
  browser that did it a new session. The old one is over, and with it every copy. A new
  password ends all other sessions too, and a code all those that had not given one.
- **Late answers.** Each login has a cookie name of its own, and the latest counts. So
  an answer that arrives late, from the account that was logged in before, cannot put an
  older session back. Logging in ends the session the browser had.
- **An authenticator's code is accepted once**, however many requests bring it
  together. Better Auth takes one again while it is current; here a code that has been
  used is recorded, and only the request that recorded it goes on.
- **Authenticator secrets** are encrypted under a key made from
  `USER_API_KEYS_ENCRYPTION_SECRET`; without that value nobody's authenticator works any
  more.
- **Mailed links** carry 256 random bits, and are for one account and, for a new address,
  that address. A sign-up's and a reset's are the same kind: both let whoever reads the
  mailbox choose the password. Of several requests with the same link one succeeds. A
  newer link makes the older one for the same purpose worthless, as soon as the mail
  server has taken it.
  Links open `FRONTEND_URL`, whatever host a request names. The secret is behind the
  `#`, which browsers send to no server, and opening a link does nothing: a scanner
  that opens every link in a message uses none up.
- **Guessing.** 10 wrong passwords per address and 10 codes per account in 15 minutes
  (`RATE_LIMIT_AUTH_ACCOUNT_*`, `RATE_LIMIT_AUTH_MFA_USER_*`), beside the limits per IP
  address. See [Lockouts](#lockouts).
- **`AUTH_SESSION_SECRET`** goes to the API only, never to the worker; beside a
  sign-in process, to that process only. A new value ends every session and every
  mailed link at once, and where requests act as their user it has to be registered
  with the database again (`migrate.sh session-secret`). To end sessions without that, use
  `sign-out` for one account, or for all: `delete from auth.sessions`, as the owner.

What it does not do:

- Whoever has `mike_auth`'s password can read password hashes, and replace one with
  their own and log in as that account; confirm an address; and make an account. An
  authenticator does not stop them, because they can remove it. Better Auth
  writes its own statements, so this login has the tables and not only functions. Keep
  it to the API. `mike_accounts`' can delete any account. Whoever has `mike_app`'s has
  all of Mike's data, can queue any other background job, the deletion of stored
  files included, and can lock people out by marking their accounts as being
  deleted.
- An account has one authenticator, not several.
- It does not notice that a session's token was copied while both use it. The copy
  ends with the session, after `AUTH_SESSION_MAX_DAYS` at the latest.
- Removing an authenticator takes a session that has used it, and no password or
  new code. Once an account's last one is gone, a login that was waiting to give
  its code goes on without. Supabase's sign-in does the same.
- It has no way to bring accounts over from Supabase Auth.
- It cannot invite someone by mail.
- The Word add-in has no button for company logins.
- Mail is not queued or retried, and has one language and one design.
- An address that nobody confirms stays in `auth.users`, without a password and
  without holding the address back from its owner.
- It has not been reviewed by a security specialist.

### Lockouts

A limit on wrong passwords for an address is also a way to shut its owner out, by
guessing wrong on purpose. The built-in sign-in has the same limit as Supabase's: 10 in
15 minutes for an address, whoever makes them, and nobody logs in to it until they are
over. Browsers that are logged in stay so. An authenticator app makes guessing useless,
but does not stop this.

Each instance of the backend counts for itself, and starts again when it is restarted.
With several instances, someone can guess as often as there are instances times ten.

A network is the address the backend takes a request to come from, and that is
only as good as what the proxies in front of it say. Set `AUTH_DRIVER=builtin` on
the web app and the Word add-in's server as well as on the backend, and tell each
how many proxies there are, 0 for none:

| Variable | Set on | Counts the proxies in front of |
| --- | --- | --- |
| `WEB_TRUST_PROXY_HOPS` | the web app | the web app. Unset, none with `AUTH_DRIVER=builtin` |
| `WORD_ADDIN_TRUST_PROXY_HOPS` | the Word add-in's server | that server. The same |
| `TRUST_PROXY_HOPS` | the backend | the backend. 1 when only those two call it, 0 when browsers call it directly. The built-in sign-in does not start without it |

Too low, and all the world is one network. Too high, and anyone can say they come
from another one, and is not held by the limits per IP address. The same goes for
a web app or add-in server that has neither its count nor `AUTH_DRIVER=builtin`: it
passes on whatever `X-Forwarded-For` a browser sent, as it does with Supabase, and
the backend cannot tell. The backend's port must not be reachable around the
proxies it counts.

## Roles

`backend/scripts/plain-postgres-prelude.sql` creates what Supabase's image would
have provided. Run it before GoTrue starts and before `schema.sql`. It can be
run again at any time. With `-v auth_driver=builtin` it leaves
`supabase_auth_admin` out, and the owner owns the `auth` schema.

| Role | Logs in | Purpose |
| --- | --- | --- |
| `mike_app` | yes | The backend. Member of `service_role`, with its own `BYPASSRLS` |
| `mike_auth`, `mike_accounts` | yes | The backend's [other logins](#three-logins) with the built-in sign-in, created only for that. Members of nothing |
| `mike_user` | yes | The login a request's statements run on with [`DB_ACCESS_MODE=user`](deployment.md#on-plain-postgres-db_driverpostgres), created only when its password is given. Member of `authenticated`, without inheriting from it; no `BYPASSRLS`. Creating it takes the right to make temporary objects from `PUBLIC` on that database and gives it back by name to every role there is but this one, `authenticated`, `anon` and `authenticator` |
| `service_role` | no | Holds every privilege the backend has; `schema.sql` and the migrations grant to it by name |
| `supabase_auth_admin` | yes | GoTrue. Owns the `auth` schema |
| `anon`, `authenticated` | no | What a signed-in user's request runs as: the row-level security policies are written for `authenticated`. `anon` holds nothing |
| `authenticator` | yes | PostgREST. Created only when its password is given |
| `postgres` | no, if the prelude creates it | One of GoTrue's migrations grants to this name |

- **Why `mike_app` needs `BYPASSRLS` itself.** Every table has row-level security
  on, and its policies are for signed-in users. Membership passes on
  `service_role`'s grants but not its `BYPASSRLS`; a member without the attribute
  sees no rows and cannot insert.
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

### A database that Supabase's deployment scripts have touched

`backend/scripts/vercel-start.sh`, like `db-init` on an older Compose install, runs
`grant all privileges on all tables in schema public to service_role` after the
migrations, every time it starts. `mike_app` is a member of `service_role`, so that
gives it `TRIGGER`, `TRUNCATE` and `REFERENCES` and the migration ledger; the same
grant on all sequences lets it set them. That undoes
`20261222_02_owner_rights_triggers.sql`, and has a backend on the direct connection
refuse to start.

For such a database `migrate.sh up` does not help, since the migration is already
recorded. As the owner, run `backend/scripts/direct-driver-grants.sql`, and again
each time that has run. For the tables and sequences it does this:

```sql
revoke trigger, truncate, references on all tables in schema public from service_role;
revoke all on public.schema_migrations from service_role;
revoke update on all sequences in schema public from service_role;
```

## Run the database without Docker

`scripts/pg-direct-stack.sh` is for developing and testing the drivers. It needs Node, `curl`, `psql`, and the desktop app's bundled Postgres
(`npm run local:fetch` in `desktop/`). Unless it is started with `--builtin-auth`, it also needs GoTrue and PostgREST binaries beside that
Postgres, or in the directory `PG_DIRECT_BIN_DIR` names: `local:fetch` no longer fetches them, because the desktop app no longer runs them.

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
PostgREST out. Accounts are confirmed without mail, unless `PG_DIRECT_SMTP_PORT`
says where a mail catcher listens.
`up --builtin-auth` starts Postgres and nothing else, for
[the built-in sign-in](#built-in-sign-in); the choice is made when the stack is
created. `scripts/pg-direct-stack.sh --help` lists the settings.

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
runs both drivers or takes `-- --driver=supabase` for comparison. The last column
is how to run it on the built-in sign-in; each then fails if anything listens
where GoTrue, PostgREST or the gateway would.

| Command | What it runs | Built-in sign-in |
| --- | --- | --- |
| `npm run test:pg-direct:stack --prefix backend` | Every database-backed suite | Included |
| `npm run test:pg-direct:worker --prefix backend` | Two worker processes: retries, a killed worker, a database outage, deleting an account | `-- --auth=builtin` |
| `npm run test:pg-direct:api --prefix backend` | Every route of the API, comparing the two drivers' answers | `-- --auth=builtin` compares it with GoTrue, both of them mailing their links to a catcher in the test. What differs on purpose is listed at the top of the script |
| `npm run test:e2e:pg-direct` | The Playwright suite, against the built web app | `-- --auth=builtin`, with a mail catcher; its own screens then once more without one |
| `npm run bench:pg-direct --prefix backend` | Response times on both drivers | No |
