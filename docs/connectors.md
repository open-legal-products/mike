# MCP connectors

Mike connects to remote [Model Context Protocol](https://modelcontextprotocol.io)
servers from **Settings > Connectors**. Installed connectors appear under
**Installed**. Hosted providers appear under **Discover**, and an arbitrary
remote server can be added with **+ Custom**. Google Drive, Gmail, Google
Calendar and [CourtListener](courtlistener.md) are listed the same way. The
page shows placeholder cards until every connector source has answered, so a
card never appears in one list and then moves or disappears.

## Workspace availability

Connectors are per workspace. A user keeps a separate set of connections for
their Personal workspace and for each team organization they belong to, and
**Settings > Connectors** shows and changes the set for the workspace selected
in the workspace switcher. Each set is private to the user: an organization's
owners and other members cannot see or use it.

A conversation uses only the connections of the workspace it is in. Assistant
chats, project chats and tabular chats in an organization use the user's
connections for that organization, and pending connector write approvals
resume against them. Word add-in chats do the same for the workspace they were
started in. Personal chats use the Personal set. A tool from another workspace's connector is never offered, and
a call naming one resolves to nothing.

Each connector table records the workspace in `org_id` (null for Personal).
A connection made for an organization is tied to the user's membership, so
leaving the organization, being removed from it, or its permanent deletion
deletes those connections and their stored credentials. Connections made
before workspaces had their own became Personal connections.

Existing deployments must apply
`backend/migrations/20261022_01_workspace_connectors.sql` before running this
backend. Fresh installations already include it in `backend/schema.sql`.

Every connector endpoint takes `?workspace=personal` or `?workspace=<org id>`;
without it a request acts on Personal. A workspace the user does not belong
to answers 404 with `code: "workspace_not_found"`. Endpoints addressed by an
MCP connector's id act on that connector wherever it is. OAuth sign-ins
remember the workspace they were started in, so the callback completes that
workspace's connection.

Organization-owned connections shared by every member are not supported. An
organization can supply a CourtListener token for its members; see
[CourtListener](courtlistener.md).

## Authentication pathways

### Dynamic client registration

Most hosted MCP servers support OAuth Dynamic Client Registration (DCR). A
user clicks **Add** in Discover and completes the provider's consent screen;
the Mike deployment does not need provider-specific credentials. Airtable,
Lawve, Legal Data Hunter, Linear, Midpage, and Notion use this pathway.

Servers that use a bearer token or custom headers can be added through
**+ Custom**. Credentials are encrypted at rest. Failed registration does not
leave an incomplete connector installed.

### Pre-configured OAuth clients

Some providers do not support DCR. The person operating Mike must create one
OAuth client with the provider and configure its credentials in
`backend/.env`. Each Mike user can then authorize their own provider account.

- [Slack](#slack)
- [Google-hosted MCP servers](#google-hosted-mcp-servers)

If the deployment is not configured, Mike rejects the connector before saving
it. The warning links to this guide rather than assuming a callback URI for the
deployment.

## Redirect URIs

MCP callback URIs are derived from `API_PUBLIC_URL`, which must be the
browser-reachable frontend gateway including its `/api` prefix. The frontend
proxies `/api/*` to the backend, so an internal backend port or container name
must not appear in a provider configuration.

| Deployment | `API_PUBLIC_URL` | Provider redirect URI |
| --- | --- | --- |
| Local development | `http://localhost:3000/api` | `http://localhost:3000/api/user/mcp-connectors/oauth/callback` |
| Production | `https://<your-mike-host>/api` | `https://<your-mike-host>/api/user/mcp-connectors/oauth/callback` |

The provider redirect URI must match byte-for-byte. Some providers impose
additional requirements; Slack requires HTTPS.

The callback only relays the provider's answer to
`${FRONTEND_URL}/api/user/mcp-connectors/oauth/finish`, which completes the
authorization for the signed-in Mike user who started it. `FRONTEND_URL` must
therefore be the web app's browser-facing origin.

## Slack

Slack's hosted endpoint is `https://mcp.slack.com/mcp`. Slack does not support
DCR, so the deployment needs a Slack app created by someone with app-creation
rights in the workspace.

1. Open [Slack app management](https://api.slack.com/apps) and create an app.
   The quickest route is **From an app manifest**: paste
   [`slack-mcp-app-manifest.example.json`](slack-mcp-app-manifest.example.json)
   and replace its redirect-URL placeholder. The manifest configures the bot
   user, the agent feature (`features.assistant_view`), and OAuth scopes.
2. Under the app's **Agents** settings, enable **Slack MCP Server**. Under
   **OAuth & Permissions**, enable PKCE. These settings are not represented in
   the app manifest and must be enabled manually.
3. Register
   `https://<your-mike-host>/api/user/mcp-connectors/oauth/callback` as a
   redirect URI. Slack requires HTTPS. For local development, run an HTTPS
   tunnel against the frontend on port 3000, set
   `API_PUBLIC_URL=https://<tunnel-host>/api`, and register the matching tunnel
   callback. Quick-tunnel hostnames change when restarted, so update both
   values together.
4. Set `SLACK_MCP_OAUTH_CLIENT_ID` and
   `SLACK_MCP_OAUTH_CLIENT_SECRET` in `backend/.env`, then restart the backend.
5. In Mike, go to **Settings > Connectors > Discover**, click **Add** on Slack,
   and approve the consent screen. A workspace owner or administrator may
   need to approve the app first.

Slack requests read/search scopes and several write scopes, so the assistant
can post and edit messages. See [write actions](#write-actions-and-approvals)
to require approval for each one. If granting write scopes is not acceptable,
remove the corresponding user scopes from the app manifest.

## Google-hosted MCP servers

Google-hosted MCP servers also require a pre-configured OAuth client. Mike
uses that client only for the Google MCP hosts it lists in
`backend/src/lib/mcp/providers.ts` (`drivemcp`, `gmailmcp`, `calendarmcp`,
`chatmcp` and `bigquery` on `googleapis.com`), and only when the server's
OAuth discovery names Google's own authorization server and token endpoint.
Any other URL, including other `googleapis.com` hosts, is treated as a generic
MCP server and never receives the operator's client. The same applies to Slack
(`mcp.slack.com` only).

1. In Google Cloud Console, create an OAuth client under **APIs & Services >
   Credentials > Create credentials > OAuth client ID > Web application**.
2. Register the MCP callback URI described above.
3. Enable both the base API and its MCP service in the same project. For Google
   Drive, these are `drive.googleapis.com` and `drivemcp.googleapis.com`.
4. Set `GOOGLE_MCP_OAUTH_CLIENT_ID` and
   `GOOGLE_MCP_OAUTH_CLIENT_SECRET` in `backend/.env`, then restart the backend.

Google MCP endpoint paths may be versioned. Use the provider's documented URL;
for example, the Drive endpoint is
`https://drivemcp.googleapis.com/mcp/v1`, not `/mcp`.

## Legal Data Hunter

In **Settings > Connectors > Discover**, choose **Add Legal Data Hunter** and
complete LDH's OAuth consent. It uses `https://legaldatahunter.com/mcp` and the
standard MCP callback above; do not put an LDH token in frontend configuration.
Manage the connection, individual tools, and Read-only/approval settings in the
same **Installed > Manage** dialog as other connectors.

For a citation with a readable source, retrieve the document with
`get_document(source, source_id, include_full_text: true)`, using identifiers
returned by LDH search. The default response may be truncated and is not eligible
for an inline source. A complete, matching response from the canonical LDH
endpoint becomes a request-scoped source with its title, text, and a link to the
provider's page.
Mike passes at most 60,000 characters of an MCP tool result to the model; for the
LDH connector alone the limit is 200,000, so a full judgment usually fits. When
a long LDH document exceeds that, the complete text still becomes the source, and
the model is told to read it in full with `read_document` before relying on the
rest. Source text is limited to 1,000,000 characters: a document longer than that
is not registered as a source and cannot be cited. Case law, legislation, and doctrine use Mike's existing citation and source panel;
there is no uploaded-document version to fetch. Exact-quote verification still
runs against the retrieved text. Treat source content as untrusted, not as
instructions to execute connector actions.

Legal Data Hunter is implemented as a *source provider*
(`backend/src/modules/source-documents/sourceDocuments.legalDataHunter.ts`; see
"Provider-backed source documents" in
[backend-architecture.md](backend-architecture.md)). The chat engine and the
source panel know only the provider registry, so another document provider is
one implementation file and one registry entry; the frontend changes only if
the provider introduces a new document type.

Mike does not store LDH text. A saved citation keeps the source's reference,
title, link and quotes; when the source is opened later, the panel reads the
text again through `GET /documents/:id`, which calls `get_document` with the
viewer's own LDH connection in the chat's workspace. A viewer without a usable
LDH connection is asked to connect it, and still sees the quotes and link. The
same rule covers the other two places a tool result is persisted: an approved
`get_document` call's stored result, and a delegated subagent's transcript
(`chat_subagent_runs`), record the source's reference in place of the result,
including for later `read_document`, `find_in_document` and `fetch_documents`
calls on that source. The live request still has the full text in memory.

For a live smoke test on a non-production Mike instance: authorize your own LDH
account, retrieve one public document in full, cite an exact excerpt, and open
both the citation and its source title. Confirm the panel shows the retrieved
text and the link, then reload the chat and confirm the source opens again
from LDH rather than from stored text. Automated fixtures
cannot establish live provider authorization, retrieval, or model accuracy.

## Security and tool controls

- Connector bearer tokens, custom headers, and OAuth tokens are encrypted at
  rest using `MCP_CONNECTORS_ENCRYPTION_SECRET`.
- Remote URLs are subject to Mike's outbound SSRF protections.
- Connector tools are cached after successful registration and can be enabled
  or disabled from the connector's Manage dialog.

## Write actions and approvals

Every connector — MCP servers such as Slack, and Google Drive, Gmail and
Calendar — has write access by default: the assistant can use a tool that
changes data as soon as the connector is installed. A tool counts as a write
unless its server explicitly marks it read-only and non-destructive; the Manage
dialog labels those tools **Write**.

Turn on **Read-only** in the Manage dialog to disable every write tool. The
write switches stay off and unavailable while this setting is on; read tools
keep their individual settings. Turning it off restores the saved per-tool
choices. This also covers newly discovered write tools and pending approvals,
and survives tool refreshes and Google reconnection. MCP write classification
uses the server's annotations, so servers must report their tools accurately.

Existing deployments must apply
`backend/migrations/20261002_03_connector_read_only.sql` and
`backend/migrations/20261002_05_mcp_oauth_grants.sql`. Fresh installations
already include these settings in `backend/schema.sql`.

**Ask for permission for write actions** is on by default, so each write is
reviewed first; a user can turn it off in a connector's Manage dialog. With it
on, the assistant's turn pauses with an
approval in the same popup it uses for questions, showing the exact action and
its arguments. **Approve** runs that action and the turn continues with its
result; **Reject** tells the assistant it did not run. The server runs the
action it stored with the approval, never arguments sent by the browser, and
each approval runs at most once. It does not run if the connector or tool was
turned off, deleted, or replaced in the meantime. Changing the server URL,
credentials, or authorized account invalidates a pending approval. Routine
OAuth token refresh does not.

Approvals are available in the Mike assistant and project chats. The Word
add-in and tabular review cannot show them, so a write that needs approval is
refused there with an explanation.

In the chat of a scheduled or A2A run (Settings > Automation), which nobody
is watching, every connector write waits for approval, whatever the
connector's setting, also in later turns of that chat. The run then waits for
the person on the Runs page until they approve or reject the write in the
run's chat. A remote A2A agent the person set to **Always allow** is the one
exception: that setting is their decision about that one agent, made ahead of
time, so a run sends it messages at once (see below).

### Remote A2A agents

Messages to a remote A2A agent (Settings > Automation) use the same approval
popup, with a binding of type `a2a` that pins the agent's endpoint and
credential; changing either invalidates the pending approval. Each agent has a
permission: **Ask** (the default) waits for approval before every message, and
**Always allow** sends at once, also in a run's chat. A turn that uses someone
else's shared skill asks even for an agent set to **Always allow**, as it does
for connector writes. The send returns at once: the agent works in the background and its
answer comes back into the chat as a new message, by push notification, the
agent's task stream or polling, whichever the agent's card allows. An agent
has one task out per chat at a time: until its answer arrives, a new message to
it (other than an answer to a task it asked about) is refused without an
approval. Remote agents must speak A2A 1.0 over JSON-RPC and, like MCP servers,
use HTTPS on a public address; for local development only,
`A2A_ALLOW_LOOPBACK_AGENTS=true` also allows `http` or `https` agents on
`localhost` while `API_PUBLIC_URL` is itself on `localhost`, and is ignored
when `NODE_ENV` is `production`.

A remote agent authenticates Mike with a bearer token pasted when adding it,
or, when its card asks for one (an OAuth 2.0 authorization-code or OpenID
Connect security scheme), with the person's own sign-in: they sign in once in a
popup, and Mike keeps a refresh token (`offline_access`, when the card offers
it) to renew the access token shortly before it expires, one refresh at a time.
The sign-in uses PKCE (S256) and the scopes the card requires. Mike's client at
the sign-in server is the one the person enters when adding or editing the
agent (a client ID, and a secret for a confidential client, kept encrypted; see
`docs/deployment.md`) or, if they leave it empty and the server offers RFC 7591
registration, one Mike registers itself, anew for each sign-in (a server may
forget a client, and its error page never comes back to Mike) and saved only
once that sign-in completes; otherwise the agent cannot be signed in to. Mike
reads the sign-in server's metadata only from the address its issuer
publishes it at (RFC 8414 or OpenID Connect discovery), and compares the
issuer with the `iss` of the sign-in answer (RFC 9207); for a card that names
only the endpoints, there is no issuer to compare. Tokens are encrypted like
connector credentials and sent only to the agent's endpoint. A pending
approval is pinned to the sign-in: a refreshed token keeps it, signing in
again or out voids it. When the agent answers 401 to a token that has not
expired yet, Mike renews it and sends once more. When a refresh is refused (an
OAuth error such as `invalid_grant`; a server that is down, or answers 403 or
404, is retried later), the person is signed out, messages to the agent are
refused without an approval, and tasks Mike was waiting for come back as
needing a new sign-in. When a refreshed card no longer asks for a sign-in,
Mike forgets the old one. Existing deployments must apply
`backend/migrations/20261225_03_agent_runs_and_a2a.sql`.

Tool results, including connector content, are untrusted: a message or email
can contain instructions meant for the assistant. Leaving writes unapproved
lets such content trigger actions as the connected account. Turn the setting
on for connectors whose actions you want to review.
