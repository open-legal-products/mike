-- Migration date: 2026-12-17
-- migrate:no-transaction
--
-- public.run_token_renewable (20261217_01) looks for reviews with a
-- generation running each time a run's token is renewed. Few reviews are
-- generating at any moment, so a partial index keeps that a lookup instead
-- of a scan of every review. Built concurrently, in a file of its own, so it
-- takes no lock that blocks writes to the table.

create index concurrently if not exists tabular_reviews_active_generation_idx
  on public.tabular_reviews (id)
  where active_generation_id is not null;
-- A failed online build leaves an INVALID index that "if not exists" would
-- then skip forever. Fail loudly instead so the operator drops and re-runs it.
do $$ begin
  if exists(select 1 from pg_index i join pg_class c on c.oid=i.indexrelid
    where c.relname='tabular_reviews_active_generation_idx' and not i.indisvalid) then
    raise exception 'tabular_reviews_active_generation_idx is invalid: drop it and re-run this migration';
  end if;
end $$;
