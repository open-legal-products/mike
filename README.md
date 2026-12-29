# Mike

![Mike](docs/assets/link-image.jpg)

Mike (MikeOSS) is an open-source legal AI platform for document review,
drafting, and legal research.

It combines a Next.js frontend, an Express backend, Postgres, sign-in with
[Better Auth](https://better-auth.com), and Cloudflare R2-compatible object storage.
Supabase works as well, for the database and for sign-in.

Website: [mikeoss.com](https://mikeoss.com)

![Mike assistant home screen](docs/assets/mike-home.png)

## Features

- Chat with legal documents and open matters
- Review documents and apply suggested edits
- Run reusable assistant and tabular-review skills
- Organize projects, folders, and a document library
- Verify citations and research US case law with CourtListener
- Work from Microsoft Word with the task-pane add-in
- Run supported language models locally through Ollama

## Quick start

The included Docker Compose stack runs Mike, Postgres, RustFS
object storage, and local email capture without requiring managed
infrastructure.

These steps are for a new install. To update one you already have, keep its
`.env` files as they are: see
[Upgrading an existing deployment](docs/deployment.md#upgrading-an-existing-deployment).

1. Copy the local environment templates:

   ```bash
   cp .env.example .env
   cp backend/.env.example backend/.env
   ```

2. Generate the secrets Mike refuses to start without:

   ```bash
   npm run setup:secrets
   ```

   It writes `DOWNLOAD_SIGNING_SECRET`, `USER_API_KEYS_ENCRYPTION_SECRET` and
   `AUTH_SESSION_SECRET` to `backend/.env`, and to `.env` the object store's
   credentials (`STORAGE_ACCESS_KEY` and `STORAGE_SECRET_KEY`) and the database's
   four `MIKE_DB_` passwords. It fills in only values that are missing, empty or
   still a template or published demo value, and never changes a secret that is
   already set. To set them by hand, give each its own `openssl rand -hex 32`.
   Keep both files: the database only opens with the owner's password it was
   created with.

3. Add an Anthropic, Gemini, or OpenAI API key to `backend/.env`, unless you
   plan to use Ollama exclusively.

4. Start the stack. Either run the published images (built once in CI, with
   their Sentry source maps and release) by pinning a version in `.env`:

   ```bash
   echo "MIKE_IMAGE_TAG=$(cat VERSION)" >> .env
   docker compose pull && docker compose up --no-build -d
   ```

   or build everything from this checkout, which you need to do when it is
   newer than the latest release:

   ```bash
   docker compose up --build
   ```

5. Open [http://localhost:3000](http://localhost:3000) and create an account.

To stop, run `npm run stack:down` rather than `docker compose stop`: stopped
containers are never removed on their own and keep images and volumes in use.
See "Stop and clean up" in `docs/local-development.md`.

The bundled credentials and infrastructure are intended for local development
only. See [Local development](docs/local-development.md) for service endpoints,
authentication behavior, Ollama setup, and first-run guidance.

### Deploy on Vercel

To run Mike without Docker or servers of your own, deploy it to Vercel with a
Marketplace Supabase project for the database, sign-in and files. See
[Deploy on Vercel](docs/vercel.md) for the one-click button and its limits.
Open your new deployment as soon as it is ready: its first visitor creates
the first account.

### Telemetry

Mike sends scrubbed error reports (no document content, user identities, or
request data) to the project's Sentry by default. Development builds (`next dev`,
the backend run from source, the add-in's dev server) send nothing unless you
set a DSN yourself. Set `SENTRY_DISABLED=true` to
opt out, or set `SENTRY_DSN` and `FRONTEND_SENTRY_DSN` to use your own. The
backend's structured logs and counters are sent only if you set
`SENTRY_LOGS=on`. Both
take effect at runtime for the published images as well, because browser
reports travel through the Next server. See the
[observability guide](docs/observability.md) for the exact policy, per-runtime
variables, and the [Sentry data audit](docs/sentry-data-audit.md).

## Repository

| Path | Purpose |
| --- | --- |
| `frontend/` | Next.js web application |
| `backend/` | Express API, document processing, and database access |
| `word-addin/` | Microsoft Word task-pane add-in |
| `backend/schema.sql` | Complete schema for fresh databases |
| `backend/migrations/` | Dated migrations for existing deployments |
| `docker-compose.yml` | Local application and infrastructure stack |
| `docs/` | Development, deployment, testing, and feature guides |

## Documentation

- [Documentation index](docs/README.md)
- [Local development](docs/local-development.md)
- [Manual and production deployment](docs/deployment.md)
- [Troubleshooting](docs/troubleshooting.md)
- [MCP connectors](docs/connectors.md)
- [Google Workspace: Drive, Gmail, and Calendar](docs/google-workspace.md)
- [CourtListener integration](docs/courtlistener.md)
- [Microsoft Word add-in](word-addin/README.md)
- [Tamper-evident exports](docs/tamper-evident-exports.md)
- [Safe local testing](docs/safe-local-testing.md)
- [Preset contract templates and publisher credits](docs/preset-templates.md)
- [End-to-end testing and CI](docs/e2e-ci.md)
- [Contributing](CONTRIBUTING.md)
- [Open-source credits](CREDITS.md)
- [Security policy](SECURITY.md)

## System skills

Mike's system assistant and tabular-review skills are maintained in the
[`Open-Legal-Products/mike-skills`](https://github.com/Open-Legal-Products/mike-skills)
repository. See [Contributing](CONTRIBUTING.md#mike-skills) for how they are
packaged and synchronized with this application.

## License

Mike is available under the [MIT License](LICENSE).
Bundled [public contract templates](docs/preset-templates.md#maintaining-the-catalog)
retain their publishers' separate licenses and notices.
