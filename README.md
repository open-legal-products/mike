# Mike

![Mike](docs/assets/link-image.jpg)

Mike (MikeOSS) is an open-source legal AI platform for document review,
drafting, and legal research.

It combines a Next.js frontend, an Express backend, Supabase Auth/Postgres,
and Cloudflare R2-compatible object storage.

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

The included Docker Compose stack runs Mike, Supabase, RustFS object storage,
and local email capture without requiring managed infrastructure.

1. Copy the local environment templates:

   ```bash
   cp .env.example .env
   cp backend/.env.example backend/.env
   ```

2. Generate the two secrets the backend refuses to start without
   (`DOWNLOAD_SIGNING_SECRET` and `USER_API_KEYS_ENCRYPTION_SECRET` in
   `backend/.env`):

   ```bash
   npm run setup:secrets
   ```

   It fills in only values that are missing, empty or still the template
   placeholder, and never changes a secret that is already set. To do it by
   hand, set each to its own `openssl rand -hex 32`.

3. Add an Anthropic, Gemini, or OpenAI API key to `backend/.env`, unless you
   plan to use Ollama exclusively.

4. Start the stack. Either run the published images (built once in CI, with
   their Sentry source maps and release) by pinning a version in `.env`:

   ```bash
   echo "MIKE_IMAGE_TAG=$(cat VERSION)" >> .env
   docker compose pull && docker compose up --no-build -d
   ```

   or build everything from this checkout:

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

### Use your Claude, ChatGPT or Gemini account (no API key)

In **Settings → API Keys**, open Anthropic (Claude), OpenAI or Google (Gemini) and use
**Use my CLI account**. Mike then runs the official command-line tool you are already signed
in to, so chats use your own account:

| Provider | Tool | Sign in once with |
| --- | --- | --- |
| Anthropic (Claude Pro / Max) | `claude` | `claude auth login` (or the **Sign in** button) |
| OpenAI (ChatGPT Plus / Pro) | `codex` | `codex login` (or the **Sign in** button) |
| Google (Gemini) | `gemini` | `gemini`, then choose Login with Google |

Mike never sees or stores your login: the tool keeps it. Built-in CLI tools, MCP servers,
user settings/extensions, and inherited host API-key environment variables are explicitly
disabled in CLI mode.

**Capabilities & limits in CLI mode:**
- **Available:** plain text chat.
- **Unavailable:** Mike document tools, web search, tabular extraction tools, and background
  memory curation (`requireTools: true` fails explicitly rather than succeeding silently).
- **Usage & billing:** token usage is recorded from structured CLI output when reported (not
  fabricated as zero when unavailable), flat-rate CLI usage is never priced at API list rates,
  and remaining subscription quota is not estimated.
- **Deployment guard:** on for the desktop app and local development, and **off on production
  servers** unless the operator sets `ALLOW_LOCAL_CLI_ACCOUNTS=true` (never enable on a shared
  server). Google currently refuses the Gemini CLI for personal accounts; use a Gemini API key
  there.

### Trusted reference websites (domain-restricted web search)

In **Settings → Features → Web Search**, enable **Restrict search to trusted websites** and
add up to 25 trusted domains (for example, `laws.boe.gov.sa` and `moj.gov.sa`):
- Requires at least one domain before enabling; if the list is empty while restriction is on,
  web search is paused rather than falling back to open web search.
- Enforced across Tavily (`include_domains`), Brave/DuckDuckGo/DeepSeek (`site:` scoping +
  strict URL filtering), and Anthropic/OpenAI provider search (`allowedDomains`). OpenRouter
  provider search cannot enforce domain lists, so it routes to a Mike-enforced backend or
  fails closed.
- Page reading validates the initial URL, every HTTP redirect hop, and the final URL (both
  direct fetch and external search-service readers) while preserving private/internal IP
  protection.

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
