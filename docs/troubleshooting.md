# Troubleshooting

## A local account says “Email not confirmed”

Docker requires new accounts to confirm their email address. Confirm the
message in [Mailpit](http://localhost:8025), or create a new local account and
confirm that one.

For a throwaway single-user stack you may set `GOTRUE_MAILER_AUTOCONFIRM=true`
in the root `.env` and recreate the Auth service:

```bash
docker compose up -d --force-recreate auth
```

Never do this on an instance other people can reach: shares and invitations are
matched by email, so anyone who signs up with an address that has no account
yet would receive everything already shared with it.

## Production authentication email does not arrive

Authentication email is sent by Supabase Auth. Check its email-provider
settings, delivery logs, and rate limits, and configure production SMTP in the
Supabase dashboard. Mike intentionally shows the same password-reset response
for registered and unregistered addresses, so that screen cannot confirm
whether an account exists.

That response is also the same when Mike declined to ask Auth for the mail:
one address gets at most 5 sign-up and reset messages an hour. Auth also has
one hourly mail limit for every kind of Auth message on the whole instance.
When that runs out, Auth answers `over_email_send_rate_limit` ("email rate
limit exceeded"): a password reset then reports the warning
`auth.password_reset_failed`, and sign-up says too many sign-up emails were
requested. Both limits reset within the hour. See "Authentication mail
budget" in `docs/deployment.md`.

## A confirmation or password-reset link is rejected

Confirm that the deployed frontend's exact `/auth/callback` URL is present in
the Supabase Auth redirect allow list and that the Site URL uses the correct
scheme and hostname. Request a new message after correcting either value;
authentication links expire and may only be usable once. In the bundled Docker
Compose stack they expire after 10 minutes (`GOTRUE_MAILER_OTP_EXP`), and a
new sign-up for the same unconfirmed address voids the links mailed before it:
use the newest message. Too many link clicks or sign-in attempts from one
address in a short time answer `429`; wait a minute and try again. Opening
links that are no longer valid five times in a row also answers `429`, with a
`Retry-After` header saying how long to wait: 30 seconds at first, doubling
with each further stale link up to 5 minutes. Request a new message and open
only its link; a link that works clears the wait, and it clears by itself an
hour after the last failed attempt. People who share one public address (an
office network, or a reverse proxy the gateway has not been told to trust)
share that count; see "Mailed codes and attempt limits" in
`docs/deployment.md`.

For a secure email change, Supabase sends messages to both the current and new
addresses. The change remains pending until both messages are confirmed. If an
email change succeeds in Auth but the profile still shows the old address,
verify that the latest database migration has been applied
(`backend/scripts/migrate.sh status`; see "Database setup" in
`docs/deployment.md`).

## Port 54322 is already allocated

Another local Postgres or Supabase stack is using Mike's default host port.
`npm run stack:status` lists the stacks this repository has left behind,
including active stacks in other checkouts. Stop the one holding the port
(`npm run stack:down -- -p <project>` or
`supabase stop --project-id <id>`), or choose another mapping:

```bash
DB_PORT=54323 docker compose up --build
```

## Docker is slow or the disk is full of old stacks

Stopped stacks are never removed on their own; see "Stop and clean up" in
`docs/local-development.md`. `npm run stack:gc` sweeps what this repository
left behind, and `npm run stack:gc -- --deep` also drops unused images and
build cache.

## The model picker reports a missing key

Add a key under **Settings > API Keys**, or configure it in
`backend/.env` and restart the backend.

For local Ollama models, confirm `ollama list` shows an installed model and the
backend can reach the URL configured by `OLLAMA_BASE_URL`. Refresh Mike after
installing a model.

## CourtListener tools are unavailable

See [CourtListener integration](courtlistener.md#troubleshooting) for API-token
and optional bulk-data checks.

## DOC or PPT conversion fails

Legacy `.doc` and `.ppt` files are converted to PDF by LibreOffice. Install
LibreOffice and restart the backend so its conversion command is available on
the process path. `.docx` and `.pptx` files are rendered in the browser and do
not need it.

## Every page says the server isn't set up to reach the Mike API

The web app loads, but nothing signs in or loads data, and every `/api`
request answers `503` with `"code": "gateway_misconfigured"`. The frontend
server was started without a usable `API_BASE_URL`, the address it forwards
`/api` requests to. It logs the reason when it starts and on each failed
request:

```text
[api-gateway] API_BASE_URL is required at runtime. Every /api request will answer 503 until ...
```

- `API_BASE_URL is required at runtime.`: the variable is unset or empty in a
  production server (`next start`, the Docker image). Set it to the backend's
  origin as the frontend server reaches it, for example
  `API_BASE_URL=http://localhost:3001` in `frontend/.env.local`, or
  `http://backend:3001` in Compose, then restart the frontend. A root `.env`
  is read by Docker Compose, not by `next start`.
- `API_BASE_URL must be a full URL.` or `must use http or https.`: the value
  has no scheme (`localhost:3001`, `backend`) or the wrong one. Write it as
  `http://host:port` or `https://host`.
- `API_BASE_URL must not contain a username or password.`: the value has
  credentials in it (`http://user:pass@host`), which Node's `fetch` refuses.
  Remove them.
- `API_BASE_URL must not contain a query or fragment.`: the value ends in
  `?…` or `#…`. The request path is appended to the value, so it would land
  in the query or fragment. A path prefix (`https://host/api`) is fine.

The variable is read when the server runs, not when it is built, so no
rebuild is needed.

## Sentry receives no events

- The backend logs `[sentry] enabled for api` at boot when reporting is active.
  An unset custom `SENTRY_DSN` uses Mike's built-in community DSN; only
  `SENTRY_DISABLED=true` (or the automatic test-process guard) disables it.
- The browser bundle also uses the built-in DSN when no custom
  `NEXT_PUBLIC_SENTRY_DSN` is set. Only `NEXT_PUBLIC_SENTRY_DISABLED=true`
  disables reporting. Rebuild after changing either build-time value
  (`FRONTEND_SENTRY_DSN` / `FRONTEND_SENTRY_DISABLED` for the compose image).
- Prove the pipeline with `SENTRY_ENABLE_TEST_ROUTE=true` and
  `curl -i http://localhost:3001/observability/sentry-test`, or run the local
  sink in `scripts/sentry-sink.mjs`. Details in [observability.md](observability.md).

## Useful checks

```bash
npm run build --prefix backend
npm run build --prefix frontend
npm run lint --prefix frontend
```

For test commands and contribution expectations, see
[Contributing](../CONTRIBUTING.md#testing).
