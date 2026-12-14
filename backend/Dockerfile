FROM node:22-slim AS base

# src/lib/convert.ts runs soffice for document conversion.
# postgresql-client: docker-compose.yml runs db-init from this image so the
# schema and migrations applied always belong to the same release as the code
# (scripts/migrate.sh needs psql).
RUN apt-get update \
  && apt-get install -y --no-install-recommends libreoffice util-linux postgresql-client ca-certificates \
  && rm -rf /var/lib/apt/lists/*

# The document parser runs as this user, not as root like the backend, so a
# file that exploits a parser bug cannot read the backend's secrets from
# /proc/<pid>/environ (src/lib/extraction/isolated.ts). No home, no shell.
RUN groupadd --system --gid 10001 mike-parser \
  && useradd --system --uid 10001 --gid 10001 --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin mike-parser

FROM base AS build
WORKDIR /app
# .npmrc sets engine-strict: on a stale cached node:22-slim older than the
# engines floor, `npm ci` fails here with "notsup" instead of building an
# image that crashes at boot (MIKE-BACKEND-3R). `docker compose build --pull`
# refreshes the base.
COPY backend/package*.json backend/.npmrc ./
RUN npm ci && npm cache clean --force
COPY backend/ ./
COPY packages/contracts /packages/contracts
# The compose db-init step (schema.sql, migrations/, scripts/migrate.sh are
# already here) also needs the ledger-adoption script for pre-ledger volumes.
COPY docker/db-init/adopt-ledger.sh ./docker/db-init/adopt-ledger.sh
# `npm run build` stamps dist/build-identity.json with the release identity
# (packages/client/src/releaseName.cjs): the version in /VERSION, the
# repository root's file at the same relative path as in a checkout.
COPY VERSION /VERSION
COPY packages/client/src/releaseName.cjs /packages/client/src/releaseName.cjs
# Compile, then drop the build and test tooling (TypeScript, Vitest, Stryker):
# every entrypoint runs compiled dist/ with production dependencies only.
RUN npm run build && npm prune --omit=dev && npm cache clean --force

# Copy the pruned tree into a fresh runtime so the install layer with dev
# dependencies stays in the build stage.
FROM base AS app
WORKDIR /app
COPY --from=build /app /app
COPY --from=build /packages/contracts /packages/contracts

# --enable-source-maps: every entrypoint in this image (API, worker,
# sync:skills) reports stack frames as src/*.ts lines, not dist/*.js.
# Release identity: the product version and the commit this image was built
# from (docs/observability.md); Sentry tags events mike@<version>+<sha12>
# unless SENTRY_RELEASE is set. Without MIKE_VERSION the version stamped from
# /VERSION is used; without GIT_SHA the build has no commit (the context has
# no .git), so the release is mike@<version>.
ARG MIKE_VERSION=
ARG GIT_SHA=
# Reporting defaults a fork's published image can bake in (both stay
# overridable at runtime): SENTRY_DISABLED=true for a fork without its own
# Sentry, or the fork's own backend DSN. Keep these separate from runtime
# variables so empty Compose env_file values cannot erase the baked defaults.
ARG SENTRY_DISABLED=
ARG SENTRY_DSN=
ENV NODE_ENV=production NODE_OPTIONS=--enable-source-maps EXTRACTION_USER_ID=10001 \
    MIKE_VERSION=$MIKE_VERSION GIT_SHA=$GIT_SHA \
    MIKE_BUILD_SENTRY_DISABLED=$SENTRY_DISABLED MIKE_BUILD_SENTRY_DSN=$SENTRY_DSN
EXPOSE 3001
CMD ["npm", "start"]

# Vercel (docs/vercel.md): vercel.json builds `vercel-api` for the API
# service, which runs scripts/vercel-start.sh (database bootstrap and
# Supabase variable mapping) before the server. Vercel does not apply a
# service's `command` to a container service, so the stage sets it.
FROM app AS vercel-api
CMD ["bash", "/app/scripts/vercel-start.sh", "api"]

# The default target stays the plain image every other deployment uses.
FROM app
