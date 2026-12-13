-- Ceevee research history: one saved report per LinkedIn account and researched profile.
-- Additive and safe to re-run.
create table if not exists public.ceevee_reports (
  id           uuid primary key default gen_random_uuid(),
  account_urn  text not null,
  profile_key  text not null,
  data         jsonb not null,
  generated_at timestamptz not null default now(),
  unique (account_urn, profile_key)
);

create index if not exists ceevee_reports_account_idx
  on public.ceevee_reports (account_urn, generated_at desc);

-- Only the backend (service role) reads or writes this table.
alter table public.ceevee_reports enable row level security;
grant select, insert, update, delete on table public.ceevee_reports to service_role;

notify pgrst, 'reload schema';
