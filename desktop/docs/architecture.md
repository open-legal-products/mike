# How the desktop app is put together

The desktop app is an Electron window that runs Mike on the computer it is
installed on. It runs on macOS and Windows. `../README.md` covers building,
running, testing and packaging; this note describes the parts.

## The window

`src/main.js` makes one window. Its top row is the window's own page
(`src/pages/shell.html`): the tabs, Back and Forward, and on Windows a button
that opens the menu. Below the row, each tab is a separate page view showing
the Mike web app (`src/tabs/host.js`). Only the tab in front is visible, but
the others keep running, so an answer being written in a background tab is
not interrupted. Which tabs are open, their order and which is in front are
plain data (`src/tabs/model.js`), saved in `settings.json` as paths inside the
web app (`src/tabs/session.js`) and brought back at the next start. A restored
tab loads its page when it is first opened.

The web app's pages get a small bridge (`src/preload.js`): they can say what
their tab shows, ask for another tab, and ask for a document or folder of the
person's to be shown in Finder or Explorer or moved to the Trash. They name a
document or a project, never a path. The top row has a bridge of its own
(`src/shell-preload.js`). Neither page has Node.

A tab shows the web app and nothing else. Links to other sites open in the
default browser. A page may open a window of its own, which exists for the
sign-in flow of a connector; that window gets no bridge. Downloads are saved
to the Mike folder's `Exports` without a dialog.

## The three services

`src/local/supervisor.js` starts three programs when the window opens and
stops them when the app quits. All listen on `127.0.0.1`, on fixed ports
(`src/local/config.js`). If a port is already in use, nothing is started.

1. **Postgres** (42810). The pinned build in `local-stack/bin/pg`. On the first
   start `initdb` makes the database in the app's data folder. Then
   `src/local/schema.js` prepares it with the same SQL a self-hosted install
   runs: the backend's roles, the tables sign-in keeps people in, the product
   schema (`backend/schema.sql` on a new database, pending
   `backend/migrations/` otherwise), and the grants. The bundled Postgres has
   no `psql`, so this goes through the `pg` client. The skills that ship with
   the app are installed from files in the package.
2. **The backend** (42814). `backend/dist`, run by Electron's own executable in
   Node mode, so no separate Node is shipped. It connects to Postgres directly
   (`DB_DRIVER=postgres`), keeps the account itself (`AUTH_DRIVER=builtin`),
   stores its files on disk (`STORAGE_DRIVER=fs`) and is told it is the
   desktop backend (`MIKE_DESKTOP_BACKEND=1`), which leaves out sharing and
   organizations.
3. **The web server** (42815). The Next.js standalone server of the desktop
   build of `frontend/`, run the same way. The window loads its pages from it,
   and it passes API requests on to the backend.

Each service writes a log in the data folder's `local/logs`. The services are
given only the system's own environment variables and the settings above
(`src/local/environment.js`), not whatever the app was launched with.

Postgres is started with `pg_ctl start` rather than run directly
(`src/local/postgres.js`): on Windows `postgres.exe` refuses to run with an
administrator's rights, and `pg_ctl` starts it without them. When the app
quits, the backend and web server are stopped first, then Postgres with
`pg_ctl stop -m fast`.

If the app was killed with its services running, the next start ends them
first: the backend and web server it wrote down in `local/services.json`, and
a Postgres still serving the data folder.

While this happens the window shows "Starting Mike". If a service does not
start, it shows "Mike could not start" with the path of the logs and a way to
try again. A copy of the app without its services shows "This copy of Mike is
incomplete".

## The account

The backend keeps a person's work under an account everywhere it runs. Here
there is one person, so the app makes the account itself on the first start
and signs in to it on every start (`src/local/account.js`), with a password
it generated (`src/local/secrets.js`). The session cookie belongs
to the window, so every tab has it. The desktop build has no sign-in pages; if
a page tries to send the window to one, the app signs in again and returns to
where it was.

The database passwords and signing secrets are also generated on the first
start, and kept in `local/secrets.json` in the data folder. Nothing secret
ships in the app.

## The desktop build of the web app

The pages are built from `frontend/` with `MIKE_DESKTOP_BUILD=1`
(`frontend/desktopBuild.ts`). Pages that belong to the web app only (sign-in,
sign-up, passwords, organizations, invitations) are not built, and the sharing
controls shared screens would draw are replaced by ones that draw nothing.

## Documents

With `MIKE_LOCAL_FILES=1` and `MIKE_FOLDER` set, which the supervisor does,
the backend's `local-files` module keeps documents as files:

- `<Mike folder>/Library`: the library and its subfolders.
- `<Mike folder>/Projects/<name>`: a project the backend made a folder for.
  The folder is renamed when the project is.
- `<Mike folder>/Exports`: downloads.

The backend can also record a folder elsewhere as a project's folder; it never
renames or moves such a folder.

The backend takes no folder on a request's word. When the person picks a
folder in the system's folder picker, or drops one on the window, the app's
main process tells the backend of it over the channel between the two
processes (`noteChosenFolder` in `src/local/supervisor.js`, heard by
`localFiles.chosen.ts`). A request that names a folder, to ask what is in it,
to make a project of it, to say where a moved one is, or to move the Mike
folder, is answered from those choices; a path that is not among them is
answered as a folder that is not there.

The module watches these folders and also re-reads them at least once a
minute. The file decides what a document says and whether it exists; the app
decides what it was just asked to do (add, rename, move). A file that
disappears takes its document with it once it has stayed missing for a short
while.

The Mike folder is `~/Mike` unless it has been moved (`src/local/mike-folder.js`).
Moving it is done by the backend, and only the window can ask for it: the
request carries a token the app makes at start and gives to nobody else. It
can name only a folder the person picked in the system's folder picker: the
app's main process tells the backend of each pick over the channel between
the two processes (`noteChosenFolder` in `src/local/supervisor.js`, heard by
`localFiles.chosen.ts`), and the backend acts on no other path.

## What is in a package

`electron-builder` packs `src/` and `package.json` into `app.asar`, and copies
`local-stack/` into the app's resources unchanged:

| Path under `local-stack/` | What it is |
| --- | --- |
| `bin/pg` | Postgres: `postgres`, `initdb`, `pg_ctl` and their libraries. |
| `bin/notices`, `app/service-notices` | The licences of Postgres and of the packages it was fetched from. |
| `app/backend` | The backend, bundled into a few files, with the packages that must stay on disk, `schema.sql`, the migrations and the database scripts. |
| `app/frontend` | The standalone web server and the pages. |
| `app/LICENSE`, `app/SOURCE.json` | Mike's licence and the commit the package was built from. |

On macOS the result is `MikeOSS.app`. On Windows it is an installer that
installs for the current user without administrator rights. The app's data is
kept in a folder named `Mike` in the system's application-data folder on both.
