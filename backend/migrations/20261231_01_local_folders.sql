-- Migration date: 2026-12-31
-- The desktop app keeps documents in folders of the person's own: ~/Mike, and
-- any folder they make a project from. These columns record where each
-- document, folder and project is on this computer, so that the app and the
-- folder can be kept in step. They are null everywhere else.

-- A project's folder, and whether Mike made it ('new', under ~/Mike/Projects)
-- or was pointed at one the person already had ('existing', read in place).
alter table public.projects add column if not exists local_folder text;
alter table public.projects add column if not exists local_folder_kind text;
alter table public.projects drop constraint if exists projects_local_folder_kind_check;
alter table public.projects add constraint projects_local_folder_kind_check
  check (
    (local_folder is null and local_folder_kind is null)
    or (local_folder is not null and local_folder_kind in ('new', 'existing'))
  );

-- Where a folder shown in the app is on disk.
alter table public.project_subfolders add column if not exists local_path text;
alter table public.library_folders add column if not exists local_path text;

-- Where a document's file is, the storage key that stands for that file, and
-- the size and modification time it had when Mike last looked. A file whose
-- size and time are unchanged is not read again.
alter table public.documents add column if not exists local_path text;
alter table public.documents add column if not exists local_storage_key text;
alter table public.documents add column if not exists local_size bigint;
alter table public.documents add column if not exists local_mtime_ms bigint;

create index if not exists idx_documents_local_path
  on public.documents(local_path)
  where local_path is not null;
