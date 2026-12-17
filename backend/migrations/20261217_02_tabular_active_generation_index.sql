-- Migration date: 2026-12-17
--
-- public.run_token_renewable (20261217_01) looks for reviews with a
-- generation running each time a run's token is renewed. Few reviews are
-- generating at any moment, so a partial index keeps that a lookup instead
-- of a scan of every review. Built concurrently, in a file of its own, so it
-- takes no lock that blocks writes to the table.

create index concurrently if not exists tabular_reviews_active_generation_idx
  on public.tabular_reviews (id)
  where active_generation_id is not null;
