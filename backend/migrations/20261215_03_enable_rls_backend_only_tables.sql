-- Migration date: 2026-12-15
-- migrate:no-transaction

-- Turn on row-level security for the backend-only tables that still relied on
-- revoked grants alone to keep the anon and authenticated roles out.
--
-- No policies are added, so those two roles stay denied even if a table
-- privilege is ever granted to them by mistake. Nothing that works today
-- changes: the backend reads and writes as service_role, and triggers and
-- security-definer functions run as the table owner; both bypass RLS.
--
-- Each statement only flips a catalog flag (no table rewrite or scan) but
-- needs a brief ACCESS EXCLUSIVE lock. The file runs outside a transaction so
-- each lock is released before the next table is touched, and lock_timeout
-- makes a busy table fail the run instead of queueing traffic behind it.
-- Safe to re-run: enabling RLS on a table that already has it is a no-op.

set lock_timeout = '5s';

alter table if exists public.chat_messages enable row level security;
alter table if exists public.chats enable row level security;
alter table if exists public.document_edits enable row level security;
alter table if exists public.document_versions enable row level security;
alter table if exists public.documents enable row level security;
alter table if exists public.hidden_skills enable row level security;
alter table if exists public.library_folders enable row level security;
alter table if exists public.mike_skill_assets enable row level security;
alter table if exists public.mike_skills enable row level security;
alter table if exists public.project_subfolders enable row level security;
alter table if exists public.projects enable row level security;
alter table if exists public.skill_addons enable row level security;
alter table if exists public.skill_shares enable row level security;
alter table if exists public.skills enable row level security;
alter table if exists public.tabular_cells enable row level security;
alter table if exists public.tabular_review_chat_messages enable row level security;
alter table if exists public.tabular_review_chats enable row level security;
alter table if exists public.tabular_reviews enable row level security;
alter table if exists public.user_profiles enable row level security;

reset lock_timeout;
