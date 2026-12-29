-- Migration date: 2026-12-25
-- The OAuth client and scopes a person enters for an MCP connector.
--
-- Client: for a server whose authorization server does not let Mike register
-- itself, its client ID, and for a confidential client its secret, encrypted
-- like the connector's other credentials. When no client is entered, Mike
-- registers itself (RFC 7591) or uses the operator's client for a known
-- provider.
--
-- Scopes: when set, Mike asks for exactly these scopes at sign-in; when null,
-- it asks for the ones the server advertises (plus offline_access when the
-- authorization server offers it).

alter table public.user_mcp_connectors
  add column if not exists oauth_client_id text,
  add column if not exists encrypted_oauth_client_secret text,
  add column if not exists oauth_client_secret_iv text,
  add column if not exists oauth_client_secret_tag text,
  add column if not exists oauth_scopes text;

alter table public.user_mcp_connectors
  drop constraint if exists user_mcp_connectors_oauth_scopes_length;
alter table public.user_mcp_connectors
  add constraint user_mcp_connectors_oauth_scopes_length
  check (oauth_scopes is null or char_length(oauth_scopes) <= 1024);
