# Mike desktop

The desktop app for macOS and Windows. It is one window with tabs, and it runs
Mike on the computer itself: there is no server to set up and nothing else to
install.

`docs/architecture.md` describes how the parts fit together. This file is
about using the source: building, running, testing and packaging.

## What the app is

- **One window with tabs.** Each tab is a page of the Mike web app with its own
  Back and Forward list. An answer being written in one tab keeps going while
  another is in front. The tabs that were open come back, in the same order,
  the next time the app is opened.
- **Three services on this computer**, started when the app opens and stopped
  when it quits:

  | Service | Port | What it is |
  | --- | --- | --- |
  | Postgres | 42810 | The database. A pinned Postgres 17 build that ships with the app. |
  | Backend | 42814 | Mike's API (`backend/`), running on the Node that Electron carries. |
  | Web server | 42815 | The web app (`frontend/`) as a Next.js standalone server, on the same Node. |

  All three listen on `127.0.0.1` only. The ports are fixed; if another
  program is using one of them, Mike says it could not start rather than
  talking to that program.
- **Nobody signs in.** There is one person and one account, which the app
  makes on first start and signs in to by itself on every start. No page asks
  for an email address or a password.
- **No sharing and no organizations.** The desktop build of the web app leaves
  those screens out, and the backend is started with them turned off.
- **Documents are ordinary files** in the Mike folder (below).

LibreOffice is not part of the app. Where it is installed in its usual place
(`/Applications/LibreOffice.app`, or `LibreOffice` under Program Files), the
backend uses it to convert Word documents for display.

## The Mike folder

Documents are kept as files the person can open in Finder or Explorer:

| Folder | What is in it |
| --- | --- |
| `~/Mike/Library` | The library, with the same subfolders the app shows. |
| `~/Mike/Projects/<name>` | A project that Mike made a folder for. |
| `~/Mike/Exports` | What is exported or downloaded from the app. It is saved here without a dialog. |

The folder is made in the home folder on first start. **File > Open Mike
Folder** shows it, and **File > Move Mike Folder…** moves it, documents and
all, to a place the person chooses.

The Library folder and the project folders are kept in step with the app
while it is open. A document added to one of them is listed in the app. An
edited file is the same document with new contents. A renamed or moved file keeps its document, and a deleted
file takes its document with it. In the other direction, a document added,
renamed or moved in the app is added, renamed or moved on disk.

Mike's own working files are not in the Mike folder. They are in the app's
data folder (`~/Library/Application Support/Mike` on macOS, `%LOCALAPPDATA%\Mike`
on Windows):

| Path | What it is |
| --- | --- |
| `settings.json` | Window size and position, the open tabs, where the Mike folder is. |
| `local/pgdata` | The database. |
| `local/storage` | Files the backend keeps for itself. The person's documents are not here. |
| `local/secrets.json` | Passwords and signing secrets made on this computer on first start. |
| `local/logs` | One log per service: `postgres.log`, `backend.log`, `frontend.log`. |

## Requirements

- Node.js 22.24 or newer and npm.
- macOS (Apple silicon or Intel) or 64-bit Intel Windows.
- On Windows, Git for Windows. The fetch, build and stage steps are bash
  scripts; run the commands below from Git Bash so that `bash`, `tar`, `find`
  and `openssl` are Git's.

## Run from source

From the repository root:

```bash
npm ci --prefix backend
npm ci --prefix frontend
npm ci --prefix desktop

cd desktop
npm run local:fetch    # the pinned Postgres, into local-stack/bin/pg
npm run local:build    # backend/dist, and the desktop build of the frontend
npm start
```

`local:fetch` downloads the Postgres build for this machine from npm and
refuses it unless it matches the digest pinned in
`scripts/fetch-local-stack.sh`. `local:build` compiles the backend, bundles
the skill catalog (it reads it from GitHub; set `MIKE_SKILLS_GITHUB_TOKEN` if
the unauthenticated limit is in the way) and builds the frontend with
`MIKE_DESKTOP_BUILD=1 NEXT_OUTPUT_STANDALONE=1`, in an environment emptied of
the shell's own variables.

Run from source, the app uses `backend/` and `frontend/.next/standalone` from
the checkout, so rebuild after changing either. Without the three pieces it
shows "This copy of Mike is incomplete".

To work on the pages without rebuilding, point the window at a web app that is
already running:

```bash
npm start -- --server-url=http://localhost:3000
```

`MIKE_SERVER_URL` does the same. The app then starts no services and does not
sign in; this exists for development and tests only, and nothing in the app
offers it.

## Tests

```bash
npm test               # unit tests (node --test)
npm run e2e:shell      # the window and its tabs
npm run e2e:folder     # the three services and the Mike folder, without a window
npm run e2e:services   # the app with its three services
bash scripts/fetch-local-stack.test.sh
```

- `npm test` needs nothing running. `src/local/upgrade.test.js` starts a
  throwaway Postgres from the fetched build and takes a database from the
  schema baseline to today's schema through the app's own runner; it is
  skipped when Postgres has not been fetched, unless
  `MIKE_REQUIRE_LOCAL_STACK=1` makes that a failure, as CI does. Postgres does
  not run as root, so neither does this test.
- `e2e:shell` drives the window against a small local page standing in for the
  web app. It needs no services.
- `e2e:folder` and `e2e:services` need `local:fetch` and `local:build`. They
  use the app's fixed ports, so they cannot run while Mike, or another of
  them, is running.
- `e2e:shell` and `e2e:services` run the app from source. With
  `MIKE_E2E_PACKAGED=1` they run the app `npm run dist` left in `dist/`
  instead, and with `MIKE_E2E_BINARY=<path>` the app at that path.
- `scripts/fetch-local-stack.test.sh` checks, without the network, that the
  fetch script refuses a download that does not match its pin.

Every suite keeps its data and its Mike folder in a temporary directory, so
none touches the person's own.

`.github/workflows/desktop.yml` runs all of this on macOS and on Windows.

## Package

```bash
npm run dist
```

This runs `local:fetch`, `local:build` and `local:stage`, then
electron-builder (`electron-builder.local.json`). `local:stage` copies the
built backend and web server into `local-stack/app/`, installs the backend's
production dependencies and trims both; the whole of `local-stack/` goes into
the app's resources. A build is for the kind of machine that makes it.

| Built on | Result in `dist/` |
| --- | --- |
| macOS | `mac-arm64/MikeOSS.app` (`mac/MikeOSS.app` on Intel), ad-hoc signed. |
| Windows | `MikeOSS Setup <version>.exe`, an unsigned installer, and the app it installs in `win-unpacked/`. |

The Windows installer installs for the current user, under
`%LOCALAPPDATA%\Programs`, and does not ask for administrator rights.

`node scripts/check-app-size.mjs` prints what each part of the packaged app
takes and fails when a part is over its budget.

`npm run dist:shell` packages the window without the services
(`electron-builder.json`). That app can only be pointed at a running web app
with `--server-url`; CI uses it to test the window as packaged.

## Signed releases

```bash
npm run dist:signed
```

This is `npm run dist` with `electron-builder.release.json`. No certificate or
password is kept in the repository; electron-builder reads them from the
environment.

### macOS

The app is signed with a Developer ID Application certificate, with the
hardened runtime and `assets/entitlements.mac.plist`, and then notarized. The
result is a `.dmg` and a `.zip`.

- The certificate: either in the keychain of the Mac that builds, or as
  `CSC_LINK` (a `.p12` file, as a path or base64) with `CSC_KEY_PASSWORD`.
- For notarization, one of: `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD` and
  `APPLE_TEAM_ID`; or `APPLE_API_KEY`, `APPLE_API_KEY_ID` and
  `APPLE_API_ISSUER`; or `APPLE_KEYCHAIN_PROFILE` (with `APPLE_KEYCHAIN` if the
  profile is not in the default keychain).

Notarization needs every program and library inside the app to carry its own
signature, and electron-builder signs only those it is told about. So
`scripts/make-signed-local-config.mjs` lists them from `local-stack/` each
time and writes `electron-builder.release.local.json`, which is what
electron-builder is given. That file is generated and not committed.

To check a result:

```bash
codesign --verify --deep --strict --verbose=2 dist/mac-arm64/MikeOSS.app
spctl -a -vvv -t install dist/mac-arm64/MikeOSS.app
```

### Windows

The installer, the uninstaller, `MikeOSS.exe` and every `.exe`, `.dll` and
`.node` file in the app, the bundled Postgres included, are signed with
`signtool` (SHA-256, timestamped).

- `WIN_CSC_LINK`: the code-signing certificate as a `.pfx` or `.p12` file
  (a path, an `https` address or base64). `CSC_LINK` is used if it is not set.
- `WIN_CSC_KEY_PASSWORD`: its password. `CSC_KEY_PASSWORD` is used if it is
  not set.

The signed build stops with an error if there is no certificate, or if a file
cannot be signed (`win.forceCodeSigning`), so it never produces an unsigned
installer.

A certificate that cannot be exported to a file needs a change to
`electron-builder.release.json` instead of these variables: one in the Windows
certificate store, or on a hardware token, is named with
`win.signtoolOptions.certificateSubjectName` or `certificateSha1`; Azure
Trusted Signing is set up with `win.azureSignOptions` and reads
`AZURE_TENANT_ID`, `AZURE_CLIENT_ID` and `AZURE_CLIENT_SECRET`.

## Shortcuts

`Cmd` on macOS, `Ctrl` on Windows.

| Keys | Action |
| --- | --- |
| `Cmd/Ctrl+T` | New tab |
| `Cmd/Ctrl+W` | Close tab |
| `Cmd/Ctrl+Shift+T` | Reopen closed tab |
| `Ctrl+Tab`, `Ctrl+Shift+Tab` | Next tab, previous tab |
| `Cmd/Ctrl+N` | New chat |
| `Cmd/Ctrl+1` to `6` | Assistant, Projects, Library, Tabular Review, Skills, History |
| `Cmd/Ctrl+,` | Settings |
| `Cmd/Ctrl+Shift+H` | Home |
| `Cmd/Ctrl+[`, `Cmd/Ctrl+]` | Back, Forward |
| `Cmd/Ctrl+R` | Reload |
| `Cmd/Ctrl+0`, `+`, `-` | Actual size, zoom in, zoom out |

On Windows the menu is behind a button in the top row; `Alt` opens it too.

## Icon

`assets/icon.html` is the source of the icon. On a Mac, `npm run icon`
renders `assets/icon-1024.png` from it with Electron and makes
`assets/icon.icns` with `sips` and `iconutil`.

## What is in this directory

| Path | What it is |
| --- | --- |
| `src/main.js` | The window, the menu, navigation rules, downloads, starting and stopping. |
| `src/tabs/`, `src/pages/` | The tabs and the top row that shows them. |
| `src/local/` | The three services: starting them, the database, the account, secrets, the Mike folder. |
| `scripts/` | Fetch, build, stage, package, and the size check. |
| `e2e/` | The suites above. |
| `local-stack/` | Fetched and staged files that go into the package. Not committed. |
