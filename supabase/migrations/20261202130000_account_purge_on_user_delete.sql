-- Every account deletion reaches the purge sweep.
--
-- Until now only the sandbox delete path wrote to `sandbox_purge_queue`, so an
-- account deleted any other way (the Supabase dashboard, an Auth admin call, a
-- cascade from `auth.users`) left its Neo4j graph and its files behind, and the
-- graph kept serving its public pages. This trigger queues every deleted
-- `public.users` row; `/api/judge/sweep` then purges the graph, then storage,
-- and removes the queue row only once both ran.
--
-- Additive and re-runnable: a new function, `DROP TRIGGER IF EXISTS` first.

BEGIN;

-- Set once the account's graph was purged while its storage purge had to be
-- skipped (neo4j mode before GRAPH_OWNS_STORAGE). Such rows stay queued for
-- the storage step, and the sweep does not purge their graph again.
ALTER TABLE public.sandbox_purge_queue ADD COLUMN IF NOT EXISTS graph_purged_at timestamptz;

CREATE OR REPLACE FUNCTION public.queue_account_purge_on_user_delete()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  INSERT INTO public.sandbox_purge_queue (user_id)
  VALUES (OLD.id)
  ON CONFLICT (user_id) DO NOTHING;
  RETURN NULL;
END $$;

REVOKE ALL ON FUNCTION public.queue_account_purge_on_user_delete() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS queue_account_purge_on_user_delete ON public.users;
CREATE TRIGGER queue_account_purge_on_user_delete
  AFTER DELETE ON public.users
  FOR EACH ROW
  EXECUTE FUNCTION public.queue_account_purge_on_user_delete();

COMMENT ON TABLE public.sandbox_purge_queue IS
  'Account ids queued for the purge sweep (graph, then storage) after the account was deleted. Filled by the AFTER DELETE trigger on public.users for every account deletion, not only sandboxes. No FK: the user row is already gone.';

COMMIT;
