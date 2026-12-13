-- Per-account data: every row a user sees now belongs to the LinkedIn account
-- whose session is connected. account_urn is that member's profile URN
-- ("urn:li:fsd_profile:…"), which stays the same across logins/new cookies.
-- Rows created before this migration have account_urn NULL and are hidden; the
-- backend gives a conversation to an account once it shows up in that
-- account's own LinkedIn inbox (provable ownership).
-- Additive and safe to re-run.

alter table public.conversations           add column if not exists account_urn text;
alter table public.escalations             add column if not exists account_urn text;
alter table public.follow_up_records       add column if not exists account_urn text;
alter table public.cara_personas           add column if not exists account_urn text;
alter table public.cara_simulation_sessions add column if not exists account_urn text;

create index if not exists conversations_account_idx      on public.conversations (account_urn, last_activity desc);
create index if not exists escalations_account_idx        on public.escalations (account_urn, status, created_at desc);
create index if not exists follow_up_records_account_idx  on public.follow_up_records (account_urn, status, next_followup_scheduled_at);
create index if not exists cara_personas_account_idx      on public.cara_personas (account_urn, last_updated desc);
create index if not exists cara_sessions_account_idx      on public.cara_simulation_sessions (account_urn, last_activity desc);

-- Two accounts may each keep their own persona for the same LinkedIn profile.
alter table public.cara_personas drop constraint if exists cara_personas_profile_url_key;
create unique index if not exists cara_personas_account_profile_key
  on public.cara_personas (coalesce(account_urn, ''), profile_url);

notify pgrst, 'reload schema';
