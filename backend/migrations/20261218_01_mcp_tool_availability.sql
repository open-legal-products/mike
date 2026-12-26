-- Migration date: 2026-12-18
-- LOCAL DRAFT: apply and verify before deploying the corresponding backend.
-- Existing released caches represent listed tools (the prior implementation
-- deleted removed rows). Keep their settings and pending approvals unchanged.
alter table public.user_mcp_connector_tools
  add column if not exists available boolean not null default true,
  add column if not exists approval_epoch uuid;
