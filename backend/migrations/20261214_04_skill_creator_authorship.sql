-- Migration date: 2026-12-14
-- Legacy and imported skills have no proven author. Current sharing is
-- not proof either: removing the last editor must not restore trust.
alter table public.skills
  add column if not exists creator_authored boolean not null default false;
