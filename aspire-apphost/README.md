# Aspire AppHost

Runs Mike's local stack: the Compose infrastructure as containers, and the backend and frontend from source. See "Run with Aspire" in [docs/local-development.md](../docs/local-development.md) for how it differs from Compose.

```text
                                 ┌─────────┐
                                 │ Browser │
                                 └────┬────┘
           ┌──────────────────────────┼──────────────────────────┐
           │ :3000                    │ :54321                   │ :9000 uploads
           ▼                          ▼                          ▼
  ┌─────────────────┐        ┌─────────────────┐        ┌─────────────────┐
  │    frontend     │        │     gateway     │        │     storage     │
  │    next dev     │        │      nginx      │        │     RustFS      │
  └────────┬────────┘        └──┬─────┬──────┬─┘        └───┬────────┬────┘
           │ /api               │     ▲      │              ▲        ▲
           ▼                    │     │:8001 │              │        │
  ┌─────────────────┐           │     │      │              │        │
  │     backend     ├───────────┼─────┘      │              │        │
  │    tsx watch    ├───────────┼────────────┼──────────────┘        │
  │      :3001      │           ▼            ▼                       │
  └──┬──────────┬───┘      ┌─────────┐ ┌───────────┐          ┌──────────────┐
     │          │          │  auth   │ │   rest    │          │ createbucket │
     ▼          ▼          │ GoTrue  │ │ PostgREST │          │   one-shot   │
 ┌───────┐ ┌───────────┐   └──┬────┬─┘ └─────┬─────┘          └──────────────┘
 │ redis │ │   model   │      │    └─────┐   │
 │ :6379 │ │ providers │      ▼          ▼   ▼
 └───────┘ └───────────┘ ┌─────────┐  ┌───────────┐    ┌──────────┐
                         │ mailpit │  │    db     │◀───│ db-init  │
                         │  :8025  │  │ Postgres  │    │ one-shot │
                         └─────────┘  │  :54322   │    └──────────┘
                                      └───────────┘
```

The backend reaches the gateway on its internal :8001 listener. Before it starts, `skill-sync` imports the skill catalog from GitHub.

## Setup

From the repository root:

```bash
npm install --prefix aspire-apphost
```

The backend and frontend packages are installed with `npm install` on every start.

## Secrets

Secrets live in Aspire's secret store, not in `.env` files. Set the ones you use from the repository root and leave out the rest. At least one model provider is needed, unless you use Ollama only. A key that isn't set is not passed on.

```bash
# Model providers
aspire secret set Parameters:anthropic-api-key <key>
aspire secret set Parameters:openai-api-key <key>
aspire secret set Parameters:gemini-api-key <key>
aspire secret set Parameters:mistral-api-key <key>
aspire secret set Parameters:openrouter-api-key <key>
aspire secret set Parameters:xai-api-key <key>

# Amazon Bedrock: an API key, or an access key (plus a session token if temporary), and the region
aspire secret set Parameters:bedrock-api-key <key>
aspire secret set Parameters:bedrock-aws-access-key-id <access-key-id>
aspire secret set Parameters:bedrock-aws-secret-access-key <secret-access-key>
aspire secret set Parameters:bedrock-aws-session-token <session-token>
aspire secret set Parameters:bedrock-aws-region <region>

# Azure OpenAI
aspire secret set Parameters:azure-api-key <key>
aspire secret set Parameters:azure-openai-endpoint <resource-name-or-endpoint>

# Web search
aspire secret set Parameters:brave-search-api-key <key>
aspire secret set Parameters:tavily-api-key <key>

# Google sign-in
aspire secret set Parameters:google-oauth-client-id <client-id>
aspire secret set Parameters:google-oauth-client-secret <client-secret>

# Generated on the first run; set these only to choose your own
aspire secret set Parameters:download-signing-secret <value>
aspire secret set Parameters:user-api-keys-encryption-secret <value>
aspire secret set Parameters:storage-access-key <value>
aspire secret set Parameters:storage-secret-key <value>
```

Check with `aspire secret list`, which prints the values. Restart the AppHost after a change. The store belongs to the checkout's path, so every checkout or worktree has its own, and so do the data volumes.

The backend still loads `backend/.env`, and a variable left unset in the secret store is not overridden there. For Bedrock this matters: an API key takes precedence over access keys, so an `AWS_BEARER_TOKEN_BEDROCK` in `backend/.env` or your shell is used even when `bedrock-api-key` is unset here. To use access keys, remove `AWS_BEARER_TOKEN_BEDROCK` from both.

## Run

```bash
aspire run    # with Podman: export ASPIRE_CONTAINER_RUNTIME=podman first
```

Mike is at <http://localhost:3000>. `aspire run` also prints the dashboard URL.
