-- Required by the session watcher. Realtime UPDATE payloads need the previous
-- liAtHash/status to distinguish a real session replacement from a metadata
-- backfill. Apply through the project's normal Supabase migration workflow.
ALTER TABLE public.bot_sessions REPLICA IDENTITY FULL;
