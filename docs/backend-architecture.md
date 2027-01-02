# Backend architecture

The Express backend in `backend/` is organized as **domain modules over a
shared kernel, with application services for cross-domain workflows**. This page is the reference for that layout: what goes where,
the rules that keep the layers honest, and the test that enforces them.

```
backend/src/
├── app.ts                 Express app: middleware, rate limits, mounts one router per module
├── index.ts               HTTP entrypoint
├── httpShell.ts           what every HTTP process puts in front of its routes: headers, CORS, the sign-in limits
├── signIn.ts, signInApp.ts  the sign-in process: the `/auth` router alone (docs/deployment.md, "Sign-in as its own process")
├── workerRuntime.ts       queue workers entrypoint (imports modules through facades)
├── middleware/            request plumbing (auth, trusted origin) — depends on lib/ only
├── modules/<domain>/      one directory per HTTP surface (see "Module anatomy")
├── application/           account, purge and export orchestration; called by entrypoints
├── lib/                   shared kernel: infrastructure + cross-domain primitives
├── workers/, jobs/        queue consumers and scheduled jobs — reach modules via facades
└── __tests__/             cross-cutting suites, incl. architecture.test.ts
```

## Module anatomy

Every directory under `src/modules/` follows the same shape:

| File | Role |
|---|---|
| `<name>.routes.ts` | **HTTP layer.** Parses params/query/body, calls service functions, maps their typed results onto status codes and JSON. Never queries the database. |
| `<name>.service.ts` | **Facade.** The module's public surface: named re-exports of the functions other code may call. Exactly one per module. Small modules put the implementation here directly. |
| `<name>.<topic>.ts` | **Service topic files** (large modules only). Business logic and data access for one topic: `documents.versions.ts`, `user.profile.ts`, `tabular.chats.ts`… Take an explicit `db: Db`, return typed results, never touch `req`/`res`. |
| `<name>.shared.ts` | Types and helpers shared by the module's topic files but not exported through the facade. |
| `__tests__/` | Unit tests for the service functions (fake `db`), colocated with the code. |

Streaming endpoints are the one place HTTP leaks into the module body: SSE
loops (header flush, LLM stream, stop handling, assistant-message
persistence) stay in the routes file because stream lifetime *is* an HTTP
concern. Only their pre-stream preparation and post-stream persistence live in
the service. `tabular.generateStream.ts` is the single sanctioned exception
that takes `res` directly, because two routes share its *async* stream; its
header says so. Its synchronous half takes a `write` function instead — that
generation is a server-owned run, so the frames belong to the run, not to one
response.

### Server-owned runs

A *run* (`lib/streamRuns.ts`) is a generation the server owns rather than the
HTTP response that asked for it. The route registers one, writes frames into
it, and any number of responses attach: the original request, a reload, a
second tab. `write` appends to the run's frame buffer and fans out to every
attached response, `signal` aborts only on an explicit stop, and closing a
response merely detaches it. Each frame carries an SSE `id:` line with its
sequence number, which is what a client sends back as `from` when it
reconnects. A frame written with `{ replay: () => …}` still fans out live but
is replayed to a late subscriber only while the predicate holds. A run is
registered under a `key` — what may only have one run at a time — and carries
an opaque `meta` for the surface that owns it.

An SSE **comment** line (`: tool-wait`) written through `write` fans out live
but is never buffered or numbered: it is a keep-alive, so replaying it to a
late subscriber would be noise and would move every real frame's sequence
number.

Every streaming surface uses it.

#### Chat turns

The chat and project-chat streams (`POST /chat`, `POST /projects/:id/chat`)
register a run per assistant turn through `lib/assistantTurnRuns.ts`, the
chat-shaped view of the registry (key `<surface>:<chatId>`, the assistant row
id in `meta`). `attachAssistantTurnSse(res, run)` hands back the same
`{ signal, write, finish }` the older `openAssistantSse` did.

- `GET /chat/:chatId/turn/:turnId/stream?from=<seq>` attaches to a run (a
  reload, a second tab, a dropped connection): frames with `seq >= from` are
  replayed, then the live ones follow until the run ends. Visibility on the
  chat is enough, as it is for reading the transcript.
- `POST /chat/:chatId/turn/:turnId/stop` is the one way to cut a generation
  short; it needs the standing that sending does. The route's abort path
  then persists the partial answer labelled "Cancelled by user." and writes
  a `cancelled` frame before `[DONE]`, so attached readers learn the outcome.
- `GET /chat/:chatId` reports `active_turn` (`{ id, seq, assistant_message_id }`)
  while a run is generating, which is how a freshly loaded client knows to
  attach rather than treat the hidden reservation row as "no answer".
- A chat has at most one run at a time: a second `POST` while one is
  generating answers `409 turn_in_progress`.

Documents selected in an assistant document prompt remain available on later
turns of the same chat, including project chats. Each turn checks the current
caller's access and the document's active version again. Selecting a personal
file does not move it into the project or share it with other participants.

#### Tabular review chat

`POST /tabular-review/:reviewId/chat` registers the same kind of run under the
`tabular` surface (key `tabular:<chatId>`), so the two surfaces cannot collide
on a shared id and a lookup by turn id is scoped to the surface that asked.
The endpoints mirror chat's, with the tabular access model: seeing the review
is enough to attach, and stopping needs what writing the thread needs (review
chats are creator-write).

- `GET /tabular-review/:reviewId/chats/:chatId/turn/:turnId/stream?from=<seq>`
- `POST /tabular-review/:reviewId/chats/:chatId/turn/:turnId/stop`
- `GET /tabular-review/:reviewId/chats` reports `active_turn` per row, which
  is how a panel that has just loaded knows to attach. The messages endpoint
  keeps its bare array: it is the transcript, and the running turn is not in
  it yet.
- A second `POST /chat` into the same thread answers `409 turn_in_progress`.

`prepareTabularChat` is allowed to return no chat id, and a request with no
thread to key a run on keeps the old single-socket contract — nothing could
ever attach to it.

#### Tabular review generation

`POST /tabular-review/:reviewId/generate` on the synchronous path (the
default; `ASYNC_TABULAR_EXTRACTION=true` uses BullMQ workers instead, whose
durability comes from the queue) registers a run keyed `review:<reviewId>` as
soon as it has claimed the generation lease. From then on a closed socket is a
detach: the extraction keeps filling cells, the lease stays held, and the
frames wait in the run for whoever attaches next. The pre-lease guards are
still tied to the request — nothing is claimed yet, so a caller that walks
away costs nothing.

- `GET /tabular-review/:reviewId/generate/stream?from=<seq>` attaches to the
  run when this process has one, replaying `cell_update` frames from `from`
  (replaying them is idempotent) and then tailing. With no in-process run — the
  async path, another replica, a lease with nothing attached — it falls back
  to the DB-tailing view it always was. A review *viewer* is refused, as at
  `POST /generate`.
- `POST /tabular-review/:reviewId/generate/stop` is the one way to cut a
  synchronous generation short; closing the socket no longer does it. The
  stopped cells go back to `pending` and readers get a `cancelled` frame
  before `[DONE]`. With no in-process run it answers
  `404 generation_not_found`, which is also what an async-path deployment
  answers — there the work belongs to the queue.
- `GET /tabular-review/:reviewId` reports `active_generation`
  (`{ id, seq }`) while this process is generating. That is the stronger,
  *stoppable* statement; `review.is_running` (the database lease) stays and is
  also true for an async or another replica's run.
- A second `POST /generate` while a run is still streaming answers
  `409 review_running`, handing back the lease it had just claimed.

#### Word chat

`POST /word-chat` registers a run under the `word` surface. `chatId` always
exists by then — a cloud row's id, or the UUID `prepareWordChatStream` mints
for `storage: "local"` — so every Word turn is keyed and resumable, local
ones included.

- `GET /word-chat/:chatId/turn/:turnId/stream?document_id=<uuid>&from=<seq>`
- `POST /word-chat/:chatId/turn/:turnId/stop?document_id=<uuid>`
- `GET /word-chat/:chatId` reports `active_turn`. Note that it filters the
  reserved (still-empty) assistant row out of `messages`, so a turn in flight
  is visible ONLY as `active_turn` and a reattaching pane appends its own
  placeholder.
- A second `POST /word-chat` into the same chat answers
  `409 turn_in_progress`.

Both endpoints authorise **from the run**: `run.userId` must be the caller and
the run's `clientDocumentId` must be the `document_id` presented, otherwise
`404 turn_not_found`. A local chat is never persisted, so there is no row to
authorise against — and a cloud chat's row says nothing about which run is
live either.

Client tool calls need two things of the registry, both in `streamRuns.ts`:
the adapter's `: tool-wait` keep-alives are comments, so they fan out live and
are never buffered or numbered; and a `client_tool_call` frame is written with
`{ replay: () => isClientToolCallPending(callId) }`, so a pane that reattaches
while the call is outstanding is handed it and can answer the tool loop that
is still waiting, while a call that has been answered, timed out (60 s) or
cancelled is never replayed. Two panes attached at once would both execute a
replayed call; the first result settles the bridge and the second is dropped
by `submitClientToolResult`, but the document work has already happened twice.

Runs live in process memory. A finished run is retained for
`FINISHED_RUN_RETENTION_MS` (60 s) so a late reconnect still gets the
terminal frames. Runs stop after five minutes without useful progress or a
four-hour maximum lifetime (both configurable). Provider calls have separate
two-minute first-output and 60-second inter-output limits, including waiting
for response headers. Provider clocks stop at the end of each provider step,
so local tool execution is governed by its own timeout and the run limits.
Model output refreshes idle even while tabular JSON is buffered; transport
keep-alives do not. Deadline errors are preserved in history and replay, while
an explicit Stop remains a cancellation. Once a turn's signal fires, the tool
dispatcher starts none of the batch's remaining server tools (and no write
that was still waiting on a document lock, connector planning or a source
download), tools that already finished keep their events in the stored turn
(also when a later call of the batch rejects, or is still pending when the
model adapter ends the stream on the stop; a rejection after the stop ends
the turn as stopped),
and a chat, project-chat, Word chat or tabular chat route whose `runLLMStream` returns anyway (a
provider or tool that ignored the abort) takes its stop path: the turn is
stored with its stop
outcome, and is neither saved as a completed answer, given a fallback title,
nor scheduled for memory curation. A stop that lands while the finished answer
is being saved (or while its title is awaited) is checked again before the
fallback title and memory curation (in chat, project chat and Word chat): the
saved answer then gets only the stop label added, so it is stored once, ends with the outcome readers were
sent, and is neither given a fallback title nor curated.
Tabular chat checks again after saving the finished answer and after awaiting
its title. A stop during either step marks the already-saved row as stopped
instead of inserting it again, and skips memory curation. A stop during the
save also skips title generation; a title already being generated is retained.
A route that unwinds after the grace period
has already ended the run writes no more frames, because the run is finished.
A resume has to reach the replica
that is generating: run one replica, or route by session, until the buffer is moved
to shared storage. `lib/assistantSse.ts` (`openAssistantSse`) survives only
for the one case that cannot be a run: a tabular review chat whose
preparation produced no chat id, so there is no key to register under and
nothing that could ever attach.

### The service contract

A service function takes the database handle first (`db: Db`, exported from
`lib/supabase.ts`), then request-derived primitives, and returns a
discriminated union rather than throwing or writing a response:

```ts
export async function renameFolder(
  db: Db,
  args: { userId: string; folderId: string; name: string },
): Promise<ServiceResult<Folder>> {
  if (!args.name.trim()) return failure("validation", "name is required");
  const { data, error } = await db.from("folders").update(/* … */);
  if (error) return internalFailure(error);
  if (!data) return failure("not_found", "Folder not found");
  return ok(data);
}
```

The route maps the failure with `sendServiceFailure(res, result)`, so the
status-code policy (`validation` → 400, `forbidden` → 403, `not_found` → 404,
`conflict` → 409, `unavailable` → 503, `error` → 500 via `sendInternalError`)
lives in one file: `lib/serviceResult.ts`. Modules that predate the contract
carry their own `kind` strings with equivalent mappings in their routes file;
new code uses the shared one.

## The rules

1. **`lib/` never imports from `modules/` or `application/`.** The kernel does not know which
   domains exist. There are no dependency exceptions.
2. **A module is reached from outside only through its facade.** Another
   module, a worker, a job, `app.ts` — none may import a module's topic files.
   The facade is where a module decides what it exposes. Module implementations
   import siblings directly, never their own facade.
3. **Inside a module, only `*.routes.ts` may import `express`.** Everything
   else is HTTP-agnostic and testable with a fake `db`.
4. **Route files do not query the database.** Every `db.from(...)` /
   `db.rpc(...)` belongs to a service function with a name and a typed result.
5. **Facades re-export by name.** `export *` hides what a module exposes and
   invites accidental coupling.
6. **`middleware/` depends on `lib/`, not on modules or application workflows.** Request plumbing must
   not pull a domain into every request.
7. **`src/routes/` does not exist.** A new HTTP surface is a new module.
8. **Document version writes belong to `modules/documents/`.** Creation, activation, replacement, and deletion go through its facade. The architecture test also rejects direct lifecycle RPC calls from other modules.

9. **Domain implementations and facades cannot import `application/`.** Routes
   are entrypoints and may call workflows. Application services are HTTP-agnostic
   and reach domains through their facades.
10. **Source dependencies are acyclic, including erased type references.** Shared
    contracts belong below their consumers, not in the calling orchestrator.
11. **Data and auth are separate seams.** `Db` (`lib/db/`) reaches tables and
    database functions only; `RequestAuth` and `AdminAuth` (`lib/auth/`) verify
    callers and manage accounts. Only the drivers behind them may import the
    Supabase client that can do both. See "The data and auth seams" below.
12. **A rule is written once, in the database.** Service code does not ask
    which access mode the process runs in. See "Database access mode" below.

## Enforcement

`backend/src/__tests__/architecture.test.ts` walks every file under `src/`,
reads its imports, and fails on a violation of any rule above. It runs with the
normal unit suite (`npm test --prefix backend`), so a layering regression fails
CI the same way a broken assertion does. It needs no lint plugin: a directory
walk and the Babel syntax parser resolve imports, re-exports, literal dynamic
imports, `require` and type references, including configured path aliases.
`dependencyCycles.test.ts` checks all production source in backend, web, Word and
desktop, the shared `packages/` sources, and every local file they reach for
strongly connected components; type-only edges and declaration files are
included, so the gate is stronger than runtime-cycle detection. Nonliteral and unresolved local
imports fail explicitly rather than silently escaping the graph.

Each rule has an explicit allowlist in the test. Adding an entry is a reviewed
decision and needs a comment saying why; the ratchet for rule 4 records the
remaining inline queries per routes file and only ever goes down.

## The shared kernel (`lib/`)

`lib/` holds two kinds of code:

- **Infrastructure:** `db/` and `auth/` (below), `supabase`, `storage`, `queue/`, `dbq/` (durable jobs),
  `llm/`, `mcp/`, `httpError`, `serviceResult`, `pagination`, `search`,
  `privateIp`, `origins`, `runtimeConfig`, `courtlistener` (an external API
  client), `webSearch/` (Mike's own web search and page reader), `convert`,
  `pdfjs`, `zipExport`, `concurrency`.
- **Cross-domain primitives** that several modules and the job handlers share:
  `access` (project/document authorization), `audit` (audit-row writes),
  `documentTypes`, `documentVersions`, `modelSelection`, `routerModels`,
  `providerCredentials/` (owner-aware encrypted keys and settings, via `index.ts`),
  `routerModelValidation`, `userLookup`, `skillCatalog*` (used by the chat tools), `sourceDocuments`
  and pure shared utilities. Document-version reads can join across domains;
  mutations have one owner in the documents module.

The assistant engine lives in `modules/chat/engine/`. Other chat surfaces use
named exports from `chat.service.ts`. HTTP framing lives in `lib/assistantSse.ts`;
message reservation and persistence belong to the chat module.

### The data and auth seams

`createDb()` picks the driver behind `Db`: `supabase`, or `postgres`, described
below. `lib/db/driver.ts` decides which: `DB_DRIVER` when it is set, otherwise
`postgres` exactly when there is a `MIKE_DATABASE_URL`
([the whole table](plain-postgres.md#which-driver-runs)). New Compose installs have
one and older installs do not, so both are in use, and a change to a query has to
work on both. `createServerSupabase()` in
`lib/supabase.ts` is the older name of the same call. `Db` declares only the
query-builder methods this backend uses, so a method that is missing from it has
to be added to every driver first.

`backend/tools/db-surface-inventory.md` (and `.json`) lists every method, table,
embedded select, filter string, database function and error code the backend
uses, which is what a driver has to support. It is generated: after changing a
query, run `npm run inventory:db --prefix backend` and commit the result;
`dbSurfaceInventory.test.ts` fails while it is out of date.

Three calls pick the driver behind sign-in from `AUTH_DRIVER` (`lib/auth/driver.ts`):
`supabase`, which unset means, is GoTrue, and `builtin`, which new installs set, is
described below.

| Call | Gives | Used by |
| --- | --- | --- |
| `createRequestAuth()` in `lib/auth/request.ts` | `RequestAuth`: who a bearer token or cookie belongs to, and ending all their sessions | `middleware/auth.ts`, account deletion |
| `createSessionClient()` in `lib/auth/session.ts` | `SessionClient`: login, logout, password and authenticators for the browser of this request | `modules/auth/`, `modules/user/` |
| `createAdminAuth()` in `lib/auth/admin.ts` | `AdminAuth`: look up and delete accounts | Services take it next to `db` |

They are separate modules because the worker administers accounts but may not
load the session keys (`roleSecrets.contract.test.ts`). `lib/auth/types.ts`
declares only what the backend uses, in the shapes `supabase-js` answers with.
`authContract.supabase.test.ts` holds both drivers to the same behaviour: add a
case there when you use something new.

### Database access mode

`DB_ACCESS_MODE` is a process setting, read once (`lib/dbAccessMode.ts`).
With `service`, the default, a request's `db` is the deployment's own handle;
with `user` it acts as the signed-in user and row-level security applies.
`requestsActAsUser()` (`lib/requestAccessMode.ts`) answers which.

Service code should not need the answer. A rule about who may do what is a
database function that takes the acting user (`p_user_id`, `p_actor_id`),
checks them with `authz.assert_actor`, and skips only the checks its caller
has already made when `authz.is_trusted_caller()`. Both modes call it:

```ts
const { data, error } = await db.rpc("leave_chat", { p_chat_id, p_user_id, p_user_email });
if (error) return rpcFailure(error);
```

`lib/dbRefusal.ts` names what a function's error means: `dbRefusalKind`
maps the SQLSTATEs functions raise on purpose (22023 validation, 42501
forbidden, P0002 not found, 22P02 malformed id, 23514 conflict), and
`rpcFailure` turns one into a `ServiceResult` failure. Do not compare
`error.code` or an error's text at a call site.

A second TypeScript path beside the function is allowed only at a seam listed
in rule 12 of `architecture.test.ts`, with its reason: which handle a request
gets, a table closed to users that the secret key reads directly, or a
function that does more than the secret-key path. The list is a ratchet. Where
both paths answer a request, a suite in
`__tests__/integration/modeParity*.supabase.test.ts` runs the same scenarios
through each on a real stack (`helpers/modeParity.ts`) and compares answers
and rows; a known difference is pinned there until the function closes it.
Do not cache in the API anything that decides access.

### The built-in sign-in

`lib/auth/builtin/` keeps accounts in the `auth` schema that
`scripts/builtin-auth.sql` creates in GoTrue's place
([Plain Postgres](plain-postgres.md#built-in-sign-in) is the operator's guide).
[Better Auth](https://better-auth.com) does the work, called in this process.

| File | What it does |
| --- | --- |
| `session.ts` | The flows, for `SessionClient` and `RequestAuth` |
| `betterAuth.ts` | Better Auth's configuration, its connection as `mike_auth`, and the hashing of tokens and links before they reach the database. The API only |
| `providers.ts` | Google and company logins: where they start, where they land, and the one-time code that turns a landing into a session |
| `users.ts` | An account as `supabase-js` would show it |
| `links.ts`, `messages.ts` | What is mailed, when, and how long its links work; every sentence of it. `lib/mail/` has the `SMTP_*` settings and sends |
| `admin.ts` | `AdminAuth`: finds and deletes an account, as `mike_accounts`. The worker loads this one |
| `operator.ts` | What `npm run auth:admin` does, as the database's owner |
| `qr.ts` | The picture of an authenticator's setup key |
| `errors.ts` | Refusals, with the codes GoTrue uses for the same ones |

Rules to keep when changing it:

- **Leave to Better Auth what it does, and close what it leaves open here.** Three
  things are ours: a token or link is hashed under `AUTH_SESSION_SECRET` before it is
  stored, an authenticator's code is taken once (`auth.used_totp_codes`), and a session's
  level (`aal`) decides what it may do. Each has a test in
  `builtinAuth.pgdirect.test.ts` that has to pass after every upgrade of the library.
- **Keep it up to date.** It is pinned to an exact version. Read its advisories, and
  compare the tables in `builtin-auth.sql` with its schema, when you change that.
- **What two requests could race for is one statement**: an insert that conflicts, or
  a delete that returns its row, not a read and then a write.
- **What a new password ends, the database ends** (`builtin_password_changed`), so that
  the operator's commands do the same as the web app. So does a removed authenticator.
- **No HTTP endpoint of Better Auth's is mounted.** Its limits and its checks of the
  origin belong to those, so ours apply.
- **`auth.users.pending_sign_up` says whose an unconfirmed account is.** Nobody's while
  it is set: a link may claim it, and its address goes to whoever proves it. Every other
  account is somebody's, and no link opens it unless its address was confirmed. Only
  the sign-up sets it. Do not work it out from the other columns.
- **A company login's answer is checked twice.** Better Auth checks the signature, the
  audience, the time and the request it answers; `providers.ts` first refuses a document
  type and every algorithm but SHA-256 and better, which the library lets through.
- **An address counts only when it is confirmed.** Take it from
  `lib/auth/confirmedEmail.ts` for anything matched against grants, with either
  driver. The trigger that moves grants to a new address asks the same, and so
  does `org_members_by_email`, which finds the member somebody shares with.
  `user_profiles.email` is for display: it may not be confirmed.
- **The queue authorizes nothing.** `mike_app` can write a job. One that uses
  another login has to find its authorization where `mike_app` cannot write, as
  `account.delete` does (`AdminAuth.deletionRequests`). The same record says whose
  shares go, not the job's payload.
- **One token is the session**, in the cookie and as a bearer token alike. Each login,
  and each session that replaces another, has a cookie name of its own, and the latest
  counts, so a late answer puts no older one in its place (`lib/authSession.ts`).
- **What `auth.users` must have** comes from `schema.sql`: its foreign keys, and
  the columns its triggers and functions read. The comment on the table lists
  them.
- **A change to a function's signature or answer** raises the version in
  `builtin-auth.sql` and `lib/auth/verify.ts` together.

### The Postgres driver

`lib/db/postgres/` runs the same builder calls without PostgREST. A call passes
through these files in order:

| File | What it does |
| --- | --- |
| `builder.ts` | Collects the chain into a statement. A mistake in it becomes the `error` of the answer |
| `grammar.ts` | Parses select lists, filter columns, operators and `or()` strings. Produces names and values, never SQL |
| `catalog.ts` | What `public` holds: columns, keys, foreign keys, function signatures. Read once, again when a statement does not fit it, and at least every minute |
| `compile.ts` | Writes one SQL statement. A name must pass the grammar and be in the catalog, and is quoted; everything else is a bind parameter |
| `session.ts` | Runs it and words the answer: status, count, row-count refusals |
| `pool.ts`, `errors.ts` | Connections, and every failure in the codes callers already branch on |
| `role.ts` | The check of the database role, made at startup and in any case before the first statement. At startup `lib/db/index.ts` also checks that all logins of a process reach one database |

Where requests act as their user (`DB_ACCESS_MODE=user`), a request's handle
comes from `PostgresDb.as(identity)` on a second login
(`lib/db/userLogin.ts`). `session.ts` then gives every statement the caller's
credential and PostgREST's words for what is asked, and `pool.ts` sends it as
one transaction that opens with `authz.begin_request`. The driver never says
who the user is: the database looks the credential up.
`dataLogin.ts` and `userLogin.ts` hold the two logins' settings apart from
`role.ts`, so that a process given one of them loads nothing that names the
other (`roleSecrets.contract.test.ts`).

Rules to keep when changing it:

- **PostgREST decides what is right.** The answers must be the ones
  `supabase-js` gives, down to error codes and statuses. `npm run test:pg-direct`
  runs each operation through both and compares; add a case there first, and see
  what PostgREST answers. `differences.pgdirect.test.ts` holds the exceptions.
- **Postgres does the converting.** It builds the JSON of an answer and reads the
  JSON of a payload, as it does for PostgREST. A timestamp keeps its microseconds
  because no JavaScript `Date` ever holds it.
- **The catalog is a copy, and may be old.** A migration can run while every
  process and worker thread holds one. So a statement never takes from it what
  decides the value stored or the function called: a payload is read as a row of
  its table (`json_populate_record(null::table, ...)`), typed by Postgres when
  it plans the statement, and a call carries the oid of the function the catalog
  described and does nothing if that is no longer the one. A statement Postgres
  disagrees with is compiled again from a new copy.
- **A read is read-only.** `Connections.read` is for what Postgres does not let
  write, because it repeats a statement whose connection was lost. Its statement
  shares a Sync with `BEGIN READ ONLY`, so it cannot run if that fails.
- **Refuse what is not supported.** An unknown option or select syntax is an
  error, not something to ignore.
- **Only `pool.ts` loads `pg`,** and only when a statement runs, so a Supabase
  deployment does not load it (`architecture.test.ts`).

## Background jobs

`jobs/registry.ts` composes domain handlers from module facades and supplies both
handlers and terminal-failure hooks to the queue runner. Importing a module does
not mutate a global handler map. `lib/dbq/` owns delivery, claiming, retries, and
retention; domain job bodies live with documents, tabular, user, audit, and memory.
BullMQ workers are transport adapters to those same domain operations.

Stale-work sweeps live in documents and tabular. `jobs/maintenance.ts` composes
them. Account erasure and export orchestration live in `application/`, with
queue adapters in `application/jobs/`. The registry imports these adapters directly.

## Cross-domain application services

`application/accounts/` coordinates account deletion, retention and data clearing.
`application/organizations/purgeContent.ts` composes permanent content cleanup;
`orgs.deletion.ts` retains recovery-period organization suspension.
`application/exports/` validates/enqueues requests and builds artifacts, checking
permissions again when a queued request executes. No domain facade re-exports
these workflows.

Projects own `projects.lifecycle.ts` and `projects.export.ts`. Document lifecycle
mutations continue through documents. Shared credential persistence, precedence
and encryption live in `lib/providerCredentials/`; user and org adapters retain
their caller-specific policy. Shared DTOs and schemas live below implementations.

These workflows preserve existing transaction and retry boundaries. Account
erasure must refuse sole-owner blockers before destruction, retain organization
content, delete export objects before their pointers and delete auth identity last.
A cross-system workflow is not one database transaction.

## Shared operations and caller-specific policy

Reuse an existing operation before adding another service implementation. The
following rules have a single implementation:

| Operation | Owner | Caller responsibilities |
|---|---|---|
| Rename a project's or library's active document version | `modules/documents/documents.rename.ts`, exported as `renameDocument` | Supply the actor and explicit project/library scope; adapt the result to the existing endpoint shape. The operation checks project permissions and scopes both document queries. |
| Delete collection documents and durably clean all version artifacts | `modules/documents/documents.cleanup.ts`, exported as `deleteCollectionDocuments` | Project callers authorize `docs.organize` and select document IDs inside that project first. Library callers supply the authenticated user's ID and collection; the operation filters eligible IDs. Deletion repeats the scope predicates; database triggers capture source, PDF, and extracted-text keys in the same transaction. |
| Resolve a chat turn's model and reasoning level | `modules/user/user.chatSelection.ts`, exported as `resolveUserChatSelection` | Authorize the chat first; retain each surface's persistence, error mapping, and stream lifetime. Selection itself does not mutate chats or saved preferences. |
| Validate folder paths and moves; collect a deletion subtree | `lib/folderTree.ts` | Supply a scoped folder list/loader and retain the endpoint's validation order and error messages. |
| Resolve an assignable organization member | `lib/orgAccessOverrides.ts`, `findAssignableOrgMember` | Authorize the actor's access-management permission and validate the requested role before resolving the target. Preserve creator ownership and the item's visibility-specific organization-owner rules; organization admins receive no implicit Owner role. |

Shared code must preserve meaningful differences. Library renames still expose
`folder_id` and project renames still conceal denied project access as 404.
Word's local chat mode remains free of chat persistence. Copy callers explicitly
choose their transport and whether a missing rendition is optional or fatal.

### Document lifecycle

- `createDocumentVersion` atomically allocates the version number, inserts the
  row, and activates it. Stable upload IDs are idempotent: a retry neither
  overwrites metadata nor reactivates an older version.
- `createDocumentVersions` commits a copy batch's versions and pointers together.
- `activateDocumentVersion` validates that the version is live and belongs to the
  document. Use deferred activation when dependent edit rows must be saved first.
- `updateDocumentVersion` repeats the document scope and excludes tombstones.
- `deleteVersion` retains its actor checks and uses a transaction that prevents
  deleting the final live version, including concurrent deletes.
- The `document_version_cleanup` trigger records source, PDF, and extracted-text
  cleanup in the deletion/replacement transaction. Cascades use the same rule.
  `document.cleanup` retries without a terminal attempt limit, protects surviving
  storage references, and waits for an in-flight text-cache writer.
- `DB_JOBS_ENABLED=false` uses the same cleanup implementation inline. The trigger
  still retains a durable job if storage fails; normal deployments require no
  application-level path enumeration before deletion.

The lifecycle primitives are trusted persistence operations, not permission
checks. Callers must authorize the destination and separately authorize a copy
source. Project, library, skill, and upload-session policies remain explicit.

For changes to these rules, add a test of the shared operation and verify the
caller-specific permissions and response contracts. The rename route and
folder-service compatibility suites also pass against the pre-consolidation
PR snapshot (`54d067d3`), so their assertions characterize existing behavior.

### Provider-backed source documents

A source that is read from a provider rather than uploaded (CourtListener case
law, Legal Data Hunter documents) is a *source provider* in
`modules/source-documents/`:

- `sourceDocuments.types.ts` defines `SourceProvider`: which opaque document
  ids it owns (id families must not overlap; `mcp:*` belongs to Legal Data
  Hunter because its ids are keyed by connector), how its quotes are verified
  (`exact` or `fuzzy`, applied when a request-scoped source is cited and when
  citations are re-verified by `verifyCitations`, and stamped on the panel
  document as `quote_verification` so the client highlights the same way), how
  to hydrate a document for the panel (`fetch`), and optionally how to
  recognise a complete document inside an MCP tool result (`fromMcpCall`) and
  how much of a result from its server the model may see (`mcpResultChars`;
  every other connector keeps `MAX_MCP_RESULT_CHARS`).
- `sourceDocuments.providers.ts` is the registry. `getSourceDocument`
  dispatches a `GET /documents/:id` to the owning provider and deduplicates
  concurrent fetches; `externalSourceFromMcpCall` asks every provider about a
  successful connector call. No other code dispatches on a provider's
  identity; the engine's CourtListener tools predate the registry and keep
  their own case-citation handling, stamping the documents they emit through
  `stampSourceDocument`.
- One `sourceDocuments.<provider>.ts` per provider holds the implementation:
  `sourceDocuments.courtlistener.ts` hydrates `case:*` ids;
  `sourceDocuments.legalDataHunter.ts` owns `mcp:*` ids, recognises complete
  `get_document` results and reads a document again through the viewer's
  connector with `executeMcpToolOnServer`.

The chat engine consumes providers only through the facade. A source a
provider recognises in a connector result is registered for the request by
`modules/chat/engine/tools/externalSources.ts` (`DocStore.external_source`
plus `inline_text`), which makes it readable and searchable like an attachment
and citable through `createCitation`, with verbatim quotes only when the
provider verifies exactly. Nothing is persisted: a citation carries the
provider's document id, and the panel reads the text again through
`getSourceDocument` when the source is opened.

Every provider document the backend emits carries `provider` and
`quote_verification`: the registry stamps what it hands out, and the chat
engine stamps the case documents it assembles itself (`createCitation`, the
`case_citation` and `case_opinions` events) through `stampSourceDocument`.
The client reads origin and highlight exactness from those fields and falls
back to the legal document types only for documents saved before the fields
existed. Adding a provider therefore means one implementation file and one
registry entry. The frontend changes only if the provider introduces a new
`SourceDocumentType`: add it to the contract's union, to `PANEL_DOCUMENT_TYPES`
in `frontend/src/app/components/shared/types.ts`, and to the type set and icon
map in `frontend/src/app/components/shared/documentCapabilities.ts`.

## Shared API contracts

`packages/contracts` is the common declaration package for serialized assistant
activity, input requests/responses, source documents, and normalized Word edits.
All three applications resolve `@mike/contracts` to the same authored declarations.
Client event models add their rendering state locally. No client imports a backend
implementation to obtain these types. See [the package guide](../packages/contracts/README.md).

Existing module-local error unions remain supported. New operations use
`ServiceResult<T>`; a feature PR does not need to normalize unrelated endpoints.

## Adding a new domain

1. Create `src/modules/<domain>/` with `<name>.routes.ts` and
   `<name>.service.ts`; split into topic files when the service passes a few
   hundred lines.
2. Mount the router in `app.ts`.
3. Service functions take `db: Db` first and return `ServiceResult<T>` (or a
   module-local union); routes call `sendServiceFailure`.
4. Put unit tests in `src/modules/<domain>/__tests__/`; route-level behavior
   goes in `src/__tests__/integration/`.
5. Run `npm test --prefix backend -- src/__tests__/architecture.test.ts`. If it
   fails, the layering is wrong, not the test.

## Adding a feature within an existing domain

1. Find the operation's owner and call its facade. Add a topic file when the
   behavior is independently understandable; keep public exports named.
2. State the actor and resource scope in the operation's parameters. Check read
   and write permissions independently when a feature copies between scopes.
3. Change a shared wire declaration with its producer and client adapters.
4. Add the smallest useful regression test. Use the database lifecycle SQL tests
   for transaction/cascade behavior; mocks cannot establish transaction safety.
5. Run the architecture test, relevant unit/route tests, builds, and contract
   typecheck. A feature that adds a job also supplies its handler and failure
   hook through its domain facade to the composition root.

For example, a new “copy a library document into a skill” feature should need
an authorized skill operation, calls to `copyDocumentVersionFiles` and
`createDocumentVersion`, a route adapter, and tests of scope and response behavior.
It should not add another version counter, pointer update, or cleanup walker.
