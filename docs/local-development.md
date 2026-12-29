# Local development

The recommended local setup uses Docker Compose to run the application and its
infrastructure together. No managed Supabase project or object-storage account
is required.

The stack includes:

- the Mike frontend and backend;
- Postgres, which the backend connects to directly, and in which its built-in
  sign-in ([Better Auth](https://better-auth.com)) keeps accounts;
- RustFS for S3-compatible object storage; and
- Mailpit for local authentication email.

The database schema loads automatically on first boot. A stack made before
Mike did without Supabase has its Postgres image, sign-in and data API
instead, and keeps them when you update; see
[Plain Postgres](plain-postgres.md#docker-compose).

## Start the Docker stack

Copy the local environment templates, for a new stack only. One that already has
data keeps its own `.env` files.

```bash
cp .env.example .env
cp backend/.env.example backend/.env
```

Edit `backend/.env`:

- Run `npm run setup:secrets` to fill in `DOWNLOAD_SIGNING_SECRET`,
  `USER_API_KEYS_ENCRYPTION_SECRET` and `AUTH_SESSION_SECRET` (or set each to its
  own `openssl rand -hex 32`). The backend refuses to start without them. It also
  writes the object store's own `STORAGE_ACCESS_KEY` and `STORAGE_SECRET_KEY`
  and the database's four `MIKE_DB_` passwords to `.env`.
- Add an Anthropic, Gemini, or OpenAI API key, unless you plan to use Ollama
  exclusively.

Docker Compose supplies the local database, sign-in and object-storage settings, so
leave those values unchanged. Then start the stack:

```bash
docker compose up --build
```

Open [http://localhost:3000](http://localhost:3000). The first visitor makes the
first account there.

`npm run stack:up -- --build` does the same thing but first sweeps stacks left
behind by earlier checkouts, worktrees, and reviews (see "Stop and clean up").

## Stop and clean up

Ctrl-C, `docker compose stop`, and `docker stop` leave containers in `Exited`
state, pinning their images and volumes. Manually stopped containers using
`restart: unless-stopped` stay stopped across Docker restarts, but their disk
resources remain allocated. Every checkout directory (or `-p` project name)
creates its own set. Use the lifecycle script to remove containers when done:

```bash
npm run stack:down              # remove containers + network, keep data volumes
npm run stack:down -- --purge   # also delete the data volumes and local images
npm run stack:status            # what this repo has running or left behind
npm run stack:gc                # sweep leftovers (runs automatically before
                                # stack:up and the e2e setup script)
```

The sweep removes containers and networks from fully stopped Compose projects
identified by this repository's Compose marker (or a missing checkout with a
`mike` project prefix), and Supabase CLI stacks for this checkout's `project_id`
plus ids in `MIKE_GC_SUPABASE_PROJECTS`. Only `created`, `exited`, and `dead`
containers qualify. Running, paused, restarting, and other active states are
protected; removal is never forced if a container starts during the sweep.

Data volumes require verified ownership and at least `MIKE_GC_VOLUME_AGE_DAYS`
(default 7) of recorded idle time. A shared cleanup record preserves ownership
and observed activity after containers are removed, so repeated sweeps keep
recently used data. Volume creation age is never treated as last use. Known
foreign projects and volumes still referenced by other containers are kept.
Unknown named volumes are kept even if their project name starts with `mike`;
remove these explicitly after inspecting them. Allowed Supabase and anonymous
orphans without history start a fresh grace period when first observed.

Records live under `${XDG_STATE_HOME:-$HOME/.local/state}/mike/stack-gc`, shared
across checkouts but isolated by Docker daemon and volume creation timestamp.
`MIKE_GC_STATE_DIR` overrides that directory. Keep the same directory across
runs. Missing history causes conservative retention; malformed records or a
write failure stop cleanup before containers are removed. A lock prevents
concurrent sweeps; after an interrupted process, remove its reported `.lock`
directory only once no sweep is running. Activity is observed during sweeps;
reuse followed by removal entirely between sweeps cannot be detected. Use
`MIKE_GC=0` to disable automatic cleanup when managing volumes outside this
workflow.

`npm run stack:gc -- --dry-run` previews the same container and volume plan as
execution, including volumes that become unreferenced after teardown, without
changing cleanup records. Docker still refuses removal if a new container
references a volume after planning. Dangling images and old build cache are
also pruned; `-- --deep` removes all unused images and build cache. Set
`MIKE_GC=0` to skip the automatic sweep in `stack:up` and the e2e setup script.

For the Supabase CLI stack used by `npm run test:e2e:local` and
`npm run test:stack`, `supabase stop` removes the containers and keeps the
data; `supabase stop --no-backup` removes both.

## Supabase CLI stack

`supabase start`, run from `backend/`, starts only the services Mike uses:
Postgres, Auth, the data API, the gateway, and the local mail catcher. The
others are disabled in `backend/supabase/config.toml`. To browse tables in
Supabase Studio, set `enabled = true` under `[studio]` there and restart the
stack; Studio is then at `http://localhost:54323`.

## Local service endpoints

| Service | Address | Notes |
| --- | --- | --- |
| Mike | `http://localhost:3000` | Main application |
| Supabase API | `http://localhost:54321` | Only on an older stack: the gateway to Auth and the data API |
| Postgres | `localhost:54322` | Host access for database tools: user `postgres`, `MIKE_DB_OWNER_PASSWORD` from `.env` (`postgres` when unset) |
| RustFS console | `http://localhost:9001` | `STORAGE_ACCESS_KEY` / `STORAGE_SECRET_KEY` from `.env` (`rustfsadmin` / `rustfsadmin` when unset) |
| Mailpit | `http://localhost:8025` | Captured local auth email |

Every address above is bound to `127.0.0.1` except the web app's port, and on an
older stack the backend's. An older stack's Supabase gateway can be published with `GATEWAY_BIND_ADDRESS`; see "The bundled
Supabase's JWT secret" in [deployment.md](deployment.md) first. Such a stack
has no fixed JWT secret: `npm run setup:secrets` generates one for each
checkout, and `supabase-guard` refuses Supabase's published demo secret. The
Supabase CLI stack (`supabase start`) still uses the CLI's well-known demo
keys. The backend accepts them only while `FRONTEND_URL` and `API_PUBLIC_URL`
are loopback addresses.

## Local registration and email

The first account of a new stack is made on `/setup`, without mail. Every later one
signs up by email, and the link in the message opens a page that asks for its
password. No email leaves your machine: open [Mailpit](http://localhost:8025) to read
it. Password resets and changes of address land there as well.

An address is confirmed by mail because project, chat, review, and skill
shares and organization invitations are addressed by email: otherwise anyone who
registers an address first would inherit whatever was shared with it.
[The built-in sign-in](plain-postgres.md#mail) describes the mails, a mail server
of your own, and how to make accounts without any.

An older stack has Supabase Auth, which sends the messages itself, to the same
Mailpit. For a throwaway single-user stack of that kind you may set
`GOTRUE_MAILER_AUTOCONFIRM=true` in the root `.env`, then recreate Auth with
`docker compose up -d --force-recreate auth`. Never do that on an instance other
people can reach.

## Local Google authentication

Create a Google **Web application** OAuth client, keep its secret out of Git, and
register this authorized redirect URI:

```text
http://localhost:3000/api/auth/callback/google
```

Set the client in the root `.env`, and run `docker compose up -d`:

```env
GOOGLE_SIGN_IN_OAUTH_CLIENT_ID=<client-id>
GOOGLE_SIGN_IN_OAUTH_CLIENT_SECRET=<client-secret>
```

Add your Google account as an OAuth test user while the Google app remains in
testing.

With Supabase Auth the client is Supabase's, and so is the redirect URI:

- An older Compose stack: `http://localhost:54321/auth/v1/callback`, with
  `GOTRUE_EXTERNAL_GOOGLE_CLIENT_ID` and `GOTRUE_EXTERNAL_GOOGLE_SECRET` in the root
  `.env`. Then recreate Auth, as above.
- The Supabase CLI stack: `http://127.0.0.1:54321/auth/v1/callback`, with
  `SUPABASE_AUTH_EXTERNAL_GOOGLE_CLIENT_ID` and
  `SUPABASE_AUTH_EXTERNAL_GOOGLE_CLIENT_SECRET` in `backend/.env`. Then run
  `supabase stop` and `supabase start` in `backend/`. The checked-in configuration
  allows the web callback and the local Word dialog callback at
  `https://localhost:3200/oauth-dialog.html`.

## Local models with Ollama

[Ollama](https://ollama.com) models are discovered dynamically. Anything shown
by `ollama list` appears in Mike's model pickers under **Local**, without an API
key.

The Dockerized backend reaches Ollama on the host at
`http://host.docker.internal:11434/v1`. Override `OLLAMA_BASE_URL` if Ollama is
available elsewhere.

Choose a model that fits the host's available memory, pull it, then refresh
Mike. Replace `MODEL_TAG` with a tag from the Ollama library:

```bash
ollama pull MODEL_TAG
```

Models with tool-calling support can drive the full assistant. If a local model
rejects tools, Mike retries without them so plain chat can continue. Model size
has a significant effect on speed and memory use, especially during tabular
review where the model may run across many cells.

## First run

1. Sign up in the app.
2. If no provider key is configured in `backend/.env`, open
   **Settings > API Keys** and add one.
3. To use live US case-law tools, add CourtListener with your token under
   **Settings > Connectors**.
4. Create or open a project and start chatting with documents.

Use synthetic or public documents until you have reviewed the deployment and
data flows. See [Safe local testing](safe-local-testing.md) for guidance.

## Error tracking locally

Error reporting is enabled by default using Mike's community Sentry project.
Set `SENTRY_DISABLED=true` to opt out on the backend, and use
`NEXT_PUBLIC_SENTRY_DISABLED=true` or `REACT_APP_SENTRY_DISABLED=true` for the
web app or Word add-in. To watch events locally instead, run
`node scripts/sentry-sink.mjs` and point each runtime's DSN at it; see
[observability.md](observability.md).

## Running application code without Docker

To run the frontend and backend processes directly while using separately
configured infrastructure, follow [Manual and production deployment](deployment.md)
through environment setup and dependency installation. Then start each package
in a separate terminal:

```bash
npm run dev --prefix backend
```

```bash
npm run dev --prefix frontend
```

Open [http://localhost:3000](http://localhost:3000).

If the infrastructure you point it at is a Compose stack's, note that a new one has
nothing of Supabase's. The backend then needs the database's own addresses in
`backend/.env`:

```bash
AUTH_DRIVER=builtin
MIKE_DATABASE_URL=postgres://mike_app:<MIKE_DB_APP_PASSWORD from .env>@localhost:54322/postgres
MIKE_AUTH_DATABASE_URL=postgres://mike_auth:<MIKE_DB_AUTH_PASSWORD>@localhost:54322/postgres
MIKE_ACCOUNTS_DATABASE_URL=postgres://mike_accounts:<MIKE_DB_ACCOUNTS_PASSWORD>@localhost:54322/postgres
SMTP_HOST=localhost
SMTP_PORT=1025
SMTP_TLS=none
SMTP_FROM=Mike <mike@mike.local>
```

Mail then lands in the same Mailpit. On the Supabase CLI stack set
`AUTH_DRIVER=supabase` and the three `SUPABASE_` values instead.

For common setup problems, see [Troubleshooting](troubleshooting.md).
