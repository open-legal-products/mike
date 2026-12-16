FROM node:22-trixie-slim AS node-base

FROM node-base AS parser-helper
# Static, so the setuid helper never starts through the dynamic loader.
RUN apt-get update \
  && apt-get install -y --no-install-recommends gcc libc6-dev \
  && rm -rf /var/lib/apt/lists/*
COPY backend/office/as-parser.c /as-parser.c
RUN cc -static-pie -O2 -Wall -Wextra -Werror -o /mike-as-parser /as-parser.c

# Compile for the image's architecture. The compiler stays out of the runtime.
FROM node-base AS office-launcher
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev libseccomp-dev
COPY backend/office/launcher.c /launcher.c
RUN cc -O2 -Wall -Wextra -Werror -o /mike-soffice /launcher.c -lseccomp

FROM node-base AS base

# src/lib/convert.ts runs soffice for document conversion. Debian's first
# trixie fix for CVE-2026-63278 is in DSA-6512-1: check the installed
# converter's version and allow later security updates.
# postgresql-client: docker-compose.yml runs db-init from this image so the
# schema and migrations applied always belong to the same release as the code
# (scripts/migrate.sh needs psql).
#
# The same step builds the jail LibreOffice is confined to (chroot, see
# sofficeJail in src/lib/convert.ts): hard links to the system files it needs
# and nothing of the application's, so a document that makes it open a local
# file finds only what every copy of this image contains. Hard links made in
# the layer that installs the files cost no space. Its /var/tmp is where each
# conversion's scratch directory goes, and its /tmp holds only LibreOffice's
# IPC sockets; LibreOffice's user can write to both (it needs to) but cannot
# list them.
#
# LibreOffice needs /dev/null and /dev/urandom in the jail. A builder without
# CAP_MKNOD (Vercel's, any rootless one) cannot make device nodes, so a
# failure here is not fatal: the helper (backend/office/as-parser.c), or
# sofficeJail for a backend run as root, makes the missing ones at run time.
#
# The base image's packages lag Debian's security updates, so take them here.
# Build caches keep this layer: change the date to pick up newer fixes when
# the image scan reports one (.github/grype.yaml).
ARG PACKAGES_AS_OF=2026-12-15
RUN : "packages as of ${PACKAGES_AS_OF}" \
  && apt-get update \
  && apt-get upgrade -y \
  && apt-get install -y --no-install-recommends libreoffice libseccomp2 util-linux postgresql-client ca-certificates \
  && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libreoffice-core)" ge '4:25.2.3-2+deb13u7' \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /opt/mike-soffice-jail/usr /opt/mike-soffice-jail/dev /opt/mike-soffice-jail/tmp \
       /opt/mike-soffice-jail/var/tmp /opt/mike-soffice-jail/var/cache \
  && for entry in bin lib lib64 share; do \
       if [ -e "/usr/$entry" ]; then cp -al "/usr/$entry" "/opt/mike-soffice-jail/usr/$entry"; fi; \
     done \
  && for link in bin lib lib64; do \
       if [ -L "/$link" ]; then cp -a "/$link" "/opt/mike-soffice-jail/$link"; fi; \
     done \
  && cp -a /etc /opt/mike-soffice-jail/etc \
  && cp -a /var/cache/fontconfig /opt/mike-soffice-jail/var/cache/fontconfig \
  && chmod 1733 /opt/mike-soffice-jail/tmp /opt/mike-soffice-jail/var/tmp \
  && { mknod -m 666 /opt/mike-soffice-jail/dev/null c 1 3 \
       && mknod -m 444 /opt/mike-soffice-jail/dev/urandom c 1 9 \
       || echo "mknod is not permitted in this build: the backend makes the jail's device nodes on its first conversion"; }

# The backend runs as mike-backend and the document parser and LibreOffice
# as mike-parser, so a file that exploits a parser bug cannot read the
# backend's secrets from /proc/<pid>/environ or signal it
# (src/lib/extraction/parserUser.ts). mike-backend is also in mike-parser's
# group, to share each conversion's workspace with it. No home, no shell.
RUN groupadd --system --gid 10001 mike-parser \
  && useradd --system --uid 10001 --gid 10001 --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin mike-parser \
  && groupadd --system --gid 10002 mike-backend \
  && useradd --system --uid 10002 --gid 10002 --groups mike-parser --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin mike-backend

# A process that is not root cannot start another as mike-parser or chroot
# into the jail. This helper can, and nothing else (backend/office/as-parser.c):
# setuid root, and only mike-backend's group may run it.
COPY --from=parser-helper /mike-as-parser /usr/local/libexec/mike-as-parser
RUN chown root:mike-backend /usr/local/libexec/mike-as-parser \
  && chmod 4750 /usr/local/libexec/mike-as-parser

# Every conversion starts through this launcher (backend/office/launcher.c),
# inside the jail as well as outside it: Landlock limits what LibreOffice can
# read and write, and a seccomp filter denies it network sockets.
COPY --from=office-launcher /mike-soffice /usr/local/bin/mike-soffice
COPY --from=office-launcher /mike-soffice /opt/mike-soffice-jail/usr/local/bin/mike-soffice
# Leave /tmp for LibreOffice's local IPC socket. Keep all document and
# parser workspaces outside the directory where it can unlink sockets.
ENV TMPDIR=/var/tmp MIKE_OFFICE_LAUNCHER=/usr/local/bin/mike-soffice

FROM base AS build
WORKDIR /app
# .npmrc sets engine-strict: on a stale cached Node image older than the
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
    SOFFICE_JAIL_DIR=/opt/mike-soffice-jail MIKE_PARSER_HELPER=/usr/local/libexec/mike-as-parser \
    MIKE_VERSION=$MIKE_VERSION GIT_SHA=$GIT_SHA \
    MIKE_BUILD_SENTRY_DISABLED=$SENTRY_DISABLED MIKE_BUILD_SENTRY_DSN=$SENTRY_DSN
EXPOSE 3001
# Compose's storage-cors job writes the bucket CORS policy here, into a
# volume Docker creates owned by mike-backend from this directory.
RUN mkdir /cors && chown mike-backend:mike-backend /cors
# Every process in this image (API, worker, db-init, skill sync) runs as
# mike-backend, not root. A numeric user, so Kubernetes can check runAsNonRoot,
# and no group: Docker then applies mike-backend's groups from /etc/group,
# which an explicit "10002:10002" would drop.
USER 10002
# run-role.sh starts the server without the secrets its role does not read
# (src/lib/roleSecrets.ts). `serving` is the API, plus the worker's secrets
# unless WORKERS_MODE=none moves background work to another container.
CMD ["bash", "/app/scripts/run-role.sh", "serving", "npm", "start"]

# Vercel (docs/vercel.md): vercel.json builds `vercel-api` for the API
# service, which runs scripts/vercel-start.sh (database bootstrap and
# Supabase variable mapping) before the server. Vercel does not apply a
# service's `command` to a container service, so the stage sets it.
FROM app AS vercel-api
CMD ["bash", "/app/scripts/vercel-start.sh", "api"]

# The default target stays the plain image every other deployment uses.
FROM app
