-- Migration date: 2026-12-31
-- In the desktop app an edit the assistant proposes is applied, when the
-- person accepts it, to the document's own file. This is the hash that file
-- had when the proposal was made (and after each accepted change since), so
-- that a file changed in another program meanwhile is never overwritten.
-- Null when nothing is proposed.
alter table public.documents add column if not exists local_edit_base_sha256 text;
