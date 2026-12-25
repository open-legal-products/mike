# Local development

The recommended local setup uses Docker Compose to run the application and its
infrastructure together. No managed Supabase project or object-storage account
is required.

The stack includes:

- the Mike frontend and backend;
- Supabase Postgres, Auth, data API, and gateway;
- RustFS for S3-compatible object storage; and
- Mailpit for local authentication email.

The database schema loads automatically on first boot.

## Start the Docker stack

Copy the local environment templates:

```bash
cp .env.example .env
cp backend/.env.example backend/.env
```

Edit `backend/.env`:

- Run `npm run setup:secrets` to fill in `DOWNLOAD_SIGNING_SECRET` and
  `USER_API_KEYS_ENCRYPTION_SECRET` (or set each to its own
  `openssl rand -hex 32`). The backend refuses to start without them. It also
  writes the object store's own `STORAGE_ACCESS_KEY` and `STORAGE_SECRET_KEY`
  to `.env`, and the bundled Supabase's own `SUPABASE_JWT_SECRET` with the
  two keys signed by it. Compose will not start Supabase without those.
- Add an Anthropic, Gemini, or OpenAI API key, unless you plan to use Ollama
  exclusively.

Docker Compose supplies the local Supabase and object-storage settings, so
leave those values unchanged. Then start the stack:

```bash
docker compose up --build
```

Open [http://localhost:3000](http://localhost:3000) and sign up.

`npm run stack:up -- --build` does the same thing but first sweeps stacks left
behind by earlier checkouts, worktrees, and reviews (see "Stop and clean up").

## Run with Aspire

The Aspire AppHost in `aspire-apphost/apphost.mts` runs the same
infrastructure as Compose (Supabase Postgres, Auth, data API and gateway,
RustFS, Redis, Mailpit) as containers, and the backend and frontend from
source as `npm run dev` processes with hot reload. The Aspire dashboard shows
every resource's state, logs and environment in one place.

Prerequisites: the [Aspire CLI](https://aspire.dev) 17 or newer, Node.js 22.24 or newer
(the backend refuses to start on older versions), and
a Docker or Podman runtime. The backend runs on the host, not in its image, so
converting Office documents to PDF also needs [LibreOffice](https://www.libreoffice.org)
installed on the host. Without it uploads are still stored, but previews and
text extraction of legacy Office files fail. The backend finds `soffice` on
`PATH` and in the usual install locations, including the macOS app bundle;
anywhere else, set `SOFFICE_BINARY_PATH` (or `LIBREOFFICE_BINARY_PATH`) in
`backend/.env` to the executable. On Windows that setting is always needed:
the backend neither finds `soffice.exe` on `PATH` nor looks in the install
folder, so set it to the full path, for example
`C:\Program Files\LibreOffice\program\soffice.exe`.

1. Install the AppHost's packages and set your secrets as
   [aspire-apphost/README.md](../aspire-apphost/README.md) shows. The AppHost
   runs `npm install` for the backend and frontend on every start. Secrets
   live in Aspire's secret store: the backend's signing and encryption secrets
   and the object store's credentials are generated on the first run, and you
   add at least one model provider key, unless you plan to use Ollama only. `.env` and `backend/.env` are optional: the AppHost still
   reads non-secret settings (URLs, `GOTRUE_*` switches) from the root `.env`
   as Compose does, and the backend still loads `backend/.env`, but a value
   from the secret store always wins.
2. Start everything from the repository root:

   ```bash
   aspire run
   ```

   With Podman instead of Docker, set the runtime first:
   `export ASPIRE_CONTAINER_RUNTIME=podman`.

`aspire run` prints the dashboard URL (with a login token), for example
`https://localhost:17143/login?t=...`. Mike is at
[http://localhost:3000](http://localhost:3000) once the frontend is running;
the other host ports match the table in "Local service endpoints". Stop with
Ctrl-C: Aspire removes the containers and keeps the data in the
`mike-aspire-<hash>-db-data`, `mike-aspire-<hash>-storage-data` and
`mike-aspire-<hash>-redis-data` volumes, where `<hash>` identifies the
checkout's path. Each checkout or worktree has its own volumes, as it has its
own secret store, so a database is never opened with another checkout's
encryption secret. Delete those volumes to start from an empty database
(`docker volume ls --filter name=mike-aspire-` lists them, or
`podman volume ls --filter name=mike-aspire-` with Podman).

How it differs from Compose:

- The backend and frontend run on the host from source instead of from the
  published images. The backend reaches the Supabase gateway's internal
  listener (8001) through a loopback port Aspire assigns, and storage and
  Redis through their published host ports.
- `db-init` runs Compose's schema and migration script with the Postgres
  image's `psql` against the checkout's `backend/schema.sql`,
  `backend/migrations/` and scripts, rather than from the backend image.
- The bucket CORS policy is computed by the same script
  (`docker/storage-cors.mjs`) on the host when the AppHost starts. The
  storage guard (`docker/storage-guard.mjs`) runs only for a storage secret
  you set yourself: a generated one is never RustFS's published default.
- The containers join Aspire's default network, a session network Aspire
  creates on start and removes on stop; the AppHost defines none of its own.
- `skill-sync` imports the skill catalog before the backend starts, as in
  Compose, and also installs the backend's packages, so the backend has no
  installer of its own.
- Its containers and volumes are separate from the Compose stack's, but they
  use the same host ports, so stop one stack before starting the other.
  To run beside another stack that holds some of them, move the backend,
  storage or Redis with `BACKEND_PORT`, `STORAGE_PORT`, `STORAGE_CONSOLE_PORT`
  or `REDIS_PORT` (from the environment or the root `.env`), for example
  `BACKEND_PORT=3002 STORAGE_PORT=9100 STORAGE_CONSOLE_PORT=9101 aspire run`.
  A storage URL set explicitly, such as `R2_PUBLIC_ENDPOINT_URL` in `.env`,
  is used as it is, so update it too when you move `STORAGE_PORT`.
- Supabase uses its published demo JWT secret and keys unless
  `SUPABASE_JWT_SECRET` is set in the environment or the root `.env`; then
  the AppHost uses it with `SUPABASE_PUBLISHABLE_KEY` and
  `SUPABASE_SECRET_KEY` from the same place, as `npm run setup:secrets`
  writes them, and `supabase-guard` does not run.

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
| Supabase API | `http://localhost:54321` | Auth and data API gateway |
| Postgres | `localhost:54322` | Host access for database tools |
| RustFS console | `http://localhost:9001` | `STORAGE_ACCESS_KEY` / `STORAGE_SECRET_KEY` from `.env` (`rustfsadmin` / `rustfsadmin` when unset); with Aspire, `Parameters:storage-access-key` / `Parameters:storage-secret-key` from `aspire secret list` |
| Mailpit | `http://localhost:8025` | Captured local auth email |

Every address above is bound to `127.0.0.1` except Mike's own ports. The
Supabase gateway can be published with `GATEWAY_BIND_ADDRESS`; see "The bundled
Supabase's JWT secret" in [deployment.md](deployment.md) first. The Compose
stack has no fixed JWT secret: `npm run setup:secrets` generates one for each
checkout, and `supabase-guard` refuses Supabase's published demo secret. The
Supabase CLI stack (`supabase start`) still uses the CLI's well-known demo
keys. The backend accepts them only while `FRONTEND_URL` and `API_PUBLIC_URL`
are loopback addresses.

## Local registration and email

A new email-and-password registration must confirm its address before it can
sign in. Supabase Auth sends authentication email; the Mike backend does not
send it directly. Open [Mailpit](http://localhost:8025) to read the
confirmation message. Mailpit also captures local email-change and
password-reset messages, and no email leaves your machine. These links pass
through `/auth/callback` and return to the relevant app screen.

Confirmation is on by default because project, chat, review, and skill
shares and organization invitations are addressed by email: with autoconfirm
on, anyone who registers an address first inherits whatever was shared with
it. The backend also ignores an unconfirmed address when it matches grants and
invitations. For a throwaway single-user stack you may set
`GOTRUE_MAILER_AUTOCONFIRM=true` in the root `.env`, then recreate Auth:

```bash
docker compose up -d --force-recreate auth
```

Never enable autoconfirm on an instance other people can reach.

## Local Google authentication

Google OAuth works with either local Supabase option. Create a Google **Web
application** OAuth client and keep its secret out of Git.

For Docker Compose, register this Google authorized redirect URI:

```text
http://localhost:54321/auth/v1/callback
```

Google OAuth is enabled by default. Set the client values in the root `.env`,
or set `GOTRUE_EXTERNAL_GOOGLE_ENABLED=false` to opt out. Then recreate Auth:

```env
GOTRUE_EXTERNAL_GOOGLE_CLIENT_ID=<client-id>
GOTRUE_EXTERNAL_GOOGLE_SECRET=<client-secret>
```

```bash
docker compose up -d --force-recreate auth
```

For the Supabase CLI stack, register
`http://127.0.0.1:54321/auth/v1/callback`, then set
`SUPABASE_AUTH_EXTERNAL_GOOGLE_CLIENT_ID` and
`SUPABASE_AUTH_EXTERNAL_GOOGLE_CLIENT_SECRET` in `backend/.env`. Google OAuth
is enabled by default; set `[auth.external.google].enabled` to `false` in
`backend/supabase/config.toml` to opt out locally. Restart the stack after a
configuration change:

```bash
cd backend
supabase stop
supabase start
```

The checked-in configuration already allows the web callback and the local
Word dialog callback at `https://localhost:3200/oauth-dialog.html`. Add your
Google account as an OAuth test user while the Google app remains in testing.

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

For common setup problems, see [Troubleshooting](troubleshooting.md).
