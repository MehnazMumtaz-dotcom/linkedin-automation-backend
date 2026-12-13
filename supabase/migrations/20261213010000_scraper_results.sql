-- Scraper results: one saved profile (with its posts) per LinkedIn account.
-- Additive and safe to re-run.
create table if not exists public.scraper_results (
  id           uuid primary key default gen_random_uuid(),
  account_urn  text not null,
  profile_key  text not null,
  data         jsonb not null,
  scraped_at   timestamptz not null default now(),
  unique (account_urn, profile_key)
);

create index if not exists scraper_results_account_idx
  on public.scraper_results (account_urn, scraped_at desc);

-- Only the backend (service role) reads or writes this table.
alter table public.scraper_results enable row level security;
grant select, insert, update, delete on table public.scraper_results to service_role;

notify pgrst, 'reload schema';
