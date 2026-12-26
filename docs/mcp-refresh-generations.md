# MCP catalogue refresh generations

Local design note for the connector catalogue refresh correction. A public PRD
or publication is a separate approval step under `CONTRIBUTING.md`.

## Contract

- `reserve_mcp_tool_refresh` reserves a database-issued opaque UUID and returns
  the connector configuration snapshot before discovery starts. The latest
  reservation serialized by PostgreSQL wins, not the latest JavaScript clock
  or provider response. Network work is outside the database transaction.
- A failed latest discovery keeps the previous committed catalogue, but older
  discoveries stay superseded. Retry requires new discovery and reservation;
  never give an old payload a new token.
- `apply_mcp_tool_refresh` locks the owner-scoped connector, rejects a stale
  token before tool writes, validates retained alias ownership, and applies
  the entire catalogue in one transaction. Success consumes the token.
- Existing raw-name/alias mappings, enabled preferences and approval epochs
  survive ordinary listing updates. Missing live tools become unavailable and
  disabled with fresh approval epochs; unavailable rows retain their aliases.
  Reappearance does not restore old approvals or enable preferences. A toggle
  on an unavailable row does not make it dispatchable.
- Global alias uniqueness remains enforced by PostgreSQL. Constraint failures
  and any later mutation failure roll back the entire apply.

## Configuration and callers

Connector name, URL, encrypted authentication configuration, owner/workspace,
and OAuth grant identity changes invalidate in-flight discovery. Reassigning
an OAuth token row invalidates both connectors; parent rows are acquired in
ID order. Ordinary access-token rotation, idle bookkeeping and connector
preference updates do not invalidate discovery or overwrite preferences.
Concurrent token mutation versus cascading deletion can still form a lock
cycle: PostgreSQL aborts one transaction, whose writes roll back. Do not replay
an old catalogue payload after that failure.

Explicit refresh and initial registration distinguish supersession from
ordinary failure. Registration cleanup deletes only its own reserved
connector generation and checks returned rows; it must not delete a newer
refresh/configuration. Failure before obtaining a reservation retains the row
and reports cleanup state rather than deleting without authority.

OAuth authorization can commit before catalogue refresh fails. The callback
reports that authorization was saved and asks for a tool refresh; it does not
claim catalogue success or repeat the provider exchange. The popup carries
`authorizationSaved: true` and `catalogueRefreshed: false` for this outcome.
The registration UI also preserves the connector when a later refresh fails
after popup success, a polled committed grant, or an already-authorized start.
It reloads the latest summary when possible and keeps the last known Installed
state if reloading fails; pre-grant cancellation/failure cleanup is unchanged.

## Database access

The functions are security-invoker with fixed `public, pg_temp` search paths.
Execution is revoked from PUBLIC, anon and authenticated, and granted only to
the existing backend service role. Owner checks inside the functions preserve
the existing authenticated-route/service-role boundary; a user-ID parameter
is not independent authentication. Tool payloads contain normalized catalogue
metadata, never provider credentials. Reservation returns encrypted connector
configuration already available to this trusted backend.

## Deployment and rollback

Apply the additive migration before deploying the new backend. **Drain all old
refresh writers before enabling the new path:** legacy code writes catalogue
rows directly and ignores generation fences. Additive migration alone does
not provide safe mixed-version coexistence.

Retain additive state during rollback. Stop new writers before restoring old
code, and explicitly acknowledge restoration of the original concurrency risk;
returning to legacy writers is not an invariant-preserving rollback.

## Verification boundary

Local integration checks use actual PostgreSQL, PostgREST, Supabase and Express
routes with synthetic identity/provider seams, plus independent SQL sessions
that observe real lock waits. This does not establish hosted identity/SSO or
real-provider interoperability. Those boundaries must not be described as
verified by synthetic local tests.
