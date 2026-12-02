-- Neo4j cutover: the graph decides which item-photo files are still referenced.
--
-- In neo4j mode Postgres no longer sees photo references, so the existing
-- `media_claim_gc` (which also claims any unqueued asset older than an hour
-- that Postgres does not reference) would hand out every graph-only image.
-- These functions are the queue primitives the neo4j claim handler uses
-- instead. Purely additive and re-runnable: new function names, service-role
-- only. Supabase mode keeps calling `media_claim_gc`, unchanged.
--
-- Lock order everywhere: account -> asset -> queue row, as in the existing
-- media functions.
BEGIN;

-- The state an asset had before the queue first moved it to `deleting`, so a
-- claim the graph turns down can put it back. NULL: unknown (a crash leftover),
-- restored as `ready`.
ALTER TABLE public.media_gc_queue ADD COLUMN IF NOT EXISTS restore_state text;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'media_gc_queue_restore_state_check'
      AND conrelid = 'public.media_gc_queue'::regclass
  ) THEN
    ALTER TABLE public.media_gc_queue ADD CONSTRAINT media_gc_queue_restore_state_check
      CHECK (restore_state IS NULL OR restore_state IN ('pending', 'ready'));
  END IF;
END $$;

-- When the row went through the quarantine (`media_defer_claim`). Recorded on
-- the row, not inferred from the asset's state: a claim cut off before its
-- quarantine leaves the asset `deleting` without one.
ALTER TABLE public.media_gc_queue ADD COLUMN IF NOT EXISTS quarantined_at timestamptz;

-- Claim up to p_limit assets for collection. Candidates:
--   * queued rows that are due and carry no live claim;
--   * unqueued `deleting` assets (a crash between state change and queue row);
--   * unqueued `pending` assets older than an hour (abandoned uploads).
-- Never an unqueued `ready` asset: in neo4j mode only the graph knows whether
-- it is referenced, and the daily reconcile queues the unreferenced ones.
-- Each claim says what state the asset had just before (`previousState`),
-- whether its owner still has a `public.users` row (`ownerExists`), whether the
-- row was already queued before this claim (`wasQueued`; false for a crash
-- leftover) and whether it has been through the quarantine (`quarantined`).
-- `p_only_owner` limits the pass to one account (account purge, tests). It is
-- not named `*_id` on purpose: the RPC router treats such names as accounts.
CREATE OR REPLACE FUNCTION public.media_claim_gc_queued(p_limit integer, p_only_owner uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  claimed jsonb := '[]'::jsonb;
  candidate record;
  asset public.media_assets%ROWTYPE;
  queued public.media_gc_queue%ROWTYPE;
  token uuid;
  restored text;
  was_queued boolean;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 50 THEN
    RETURN jsonb_build_object('ok', false, 'error', jsonb_build_object('code', 'invalid_input', 'status', 400));
  END IF;
  FOR candidate IN
    SELECT a.id AS asset_id, a.owner_id FROM public.media_assets a
    LEFT JOIN public.media_gc_queue q ON q.asset_id = a.id
    WHERE a.state <> 'deleted'
      AND (p_only_owner IS NULL OR a.owner_id = p_only_owner)
      AND (
        (q.asset_id IS NOT NULL AND q.next_attempt_at <= now()
          AND (q.claim_expires_at IS NULL OR q.claim_expires_at <= now()))
        OR (q.asset_id IS NULL
          AND (a.state = 'deleting' OR (a.state = 'pending' AND a.created_at < now() - interval '1 hour'))
          AND NOT sharing_private.media_has_live_refs(a.id)))
    ORDER BY a.owner_id, a.id LIMIT p_limit
  LOOP
    PERFORM sharing_private.lock_accounts(candidate.owner_id);
    PERFORM sharing_private.media_lock_asset(candidate.asset_id);
    SELECT * INTO asset FROM public.media_assets WHERE id = candidate.asset_id FOR UPDATE;
    IF NOT FOUND THEN CONTINUE; END IF;
    -- Re-check under the locks: an unqueued asset may have become `ready` meanwhile.
    IF NOT EXISTS (SELECT 1 FROM public.media_gc_queue WHERE asset_id = asset.id)
       AND NOT (asset.state = 'deleting' OR (asset.state = 'pending' AND asset.created_at < now() - interval '1 hour')) THEN
      CONTINUE;
    END IF;
    was_queued := EXISTS (SELECT 1 FROM public.media_gc_queue WHERE asset_id = asset.id);
    INSERT INTO public.media_gc_queue(asset_id) VALUES (asset.id) ON CONFLICT DO NOTHING;
    SELECT * INTO queued FROM public.media_gc_queue WHERE asset_id = asset.id FOR UPDATE SKIP LOCKED;
    IF NOT FOUND OR queued.next_attempt_at > now() OR queued.claim_expires_at > now() THEN CONTINUE; END IF;
    IF asset.state = 'deleted' OR sharing_private.media_has_live_refs(asset.id) THEN
      -- Still referenced in Postgres (a copy lease, an avatar): off the queue,
      -- and out of `deleting` if the queue had put it there.
      IF asset.state = 'deleting' THEN
        UPDATE public.media_assets SET state = coalesce(queued.restore_state, 'ready'), updated_at = now()
          WHERE id = asset.id;
      END IF;
      DELETE FROM public.media_gc_queue WHERE asset_id = asset.id;
      CONTINUE;
    END IF;
    restored := CASE WHEN asset.state IN ('pending', 'ready') THEN asset.state ELSE queued.restore_state END;
    token := gen_random_uuid();
    UPDATE public.media_assets SET state = 'deleting', updated_at = now() WHERE id = asset.id;
    UPDATE public.media_gc_queue SET claim_token = token, restore_state = restored,
      claim_expires_at = now() + interval '2 minutes', attempt_count = attempt_count + 1
      WHERE asset_id = asset.id;
    claimed := claimed || jsonb_build_array(jsonb_build_object(
      'id', asset.id, 'bucket', asset.bucket, 'objectPath', asset.object_path, 'claimToken', token,
      'previousState', asset.state,
      'wasQueued', was_queued,
      'quarantined', queued.quarantined_at IS NOT NULL,
      'ownerExists', EXISTS (SELECT 1 FROM public.users u WHERE u.id = asset.owner_id)));
  END LOOP;
  RETURN jsonb_build_object('ok', true, 'data', jsonb_build_object('assets', claimed));
END $$;

-- Undo a claim without deleting anything: fenced on the claim token, the queue
-- row goes. The asset gets back the state it had before the queue took it
-- (the graph could not be asked), or with p_referenced (the graph still
-- references it) becomes `ready`: a referenced file is in use, and a `pending`
-- one put back would be claimed again on every batch.
CREATE OR REPLACE FUNCTION public.media_release_claim(p_asset_id uuid, p_claim_token uuid, p_referenced boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE asset public.media_assets%ROWTYPE; queued public.media_gc_queue%ROWTYPE; restored text;
BEGIN
  IF p_asset_id IS NULL OR p_claim_token IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', jsonb_build_object('code', 'invalid_input', 'status', 400));
  END IF;
  SELECT * INTO asset FROM public.media_assets WHERE id = p_asset_id;
  IF FOUND THEN PERFORM sharing_private.lock_accounts(asset.owner_id); END IF;
  PERFORM sharing_private.media_lock_asset(p_asset_id);
  SELECT * INTO asset FROM public.media_assets WHERE id = p_asset_id FOR UPDATE;
  SELECT * INTO queued FROM public.media_gc_queue WHERE asset_id = p_asset_id FOR UPDATE;
  IF NOT FOUND OR queued.claim_token IS DISTINCT FROM p_claim_token OR asset.id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', jsonb_build_object('code', 'conflict', 'status', 409));
  END IF;
  restored := asset.state;
  IF asset.state = 'deleting' THEN
    restored := CASE WHEN coalesce(p_referenced, false) THEN 'ready' ELSE coalesce(queued.restore_state, 'ready') END;
    UPDATE public.media_assets SET state = restored, updated_at = now() WHERE id = p_asset_id;
  END IF;
  DELETE FROM public.media_gc_queue WHERE asset_id = p_asset_id;
  RETURN jsonb_build_object('ok', true, 'data', jsonb_build_object('assetId', p_asset_id, 'state', restored));
END $$;

-- Put a claim back on the queue for later without deleting anything: fenced on
-- the claim token, the asset stays `deleting` (nothing can attach it) and the
-- row is due again in p_seconds. Used for the quarantine of a `ready` asset the
-- graph does not reference: it is handed out only on a later claim, after a
-- second graph check.
CREATE OR REPLACE FUNCTION public.media_defer_claim(p_asset_id uuid, p_claim_token uuid, p_seconds integer)
RETURNS jsonb LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE asset public.media_assets%ROWTYPE; queued public.media_gc_queue%ROWTYPE;
BEGIN
  IF p_asset_id IS NULL OR p_claim_token IS NULL OR p_seconds IS NULL OR p_seconds < 1 OR p_seconds > 86400 THEN
    RETURN jsonb_build_object('ok', false, 'error', jsonb_build_object('code', 'invalid_input', 'status', 400));
  END IF;
  SELECT * INTO asset FROM public.media_assets WHERE id = p_asset_id;
  IF FOUND THEN PERFORM sharing_private.lock_accounts(asset.owner_id); END IF;
  PERFORM sharing_private.media_lock_asset(p_asset_id);
  SELECT * INTO asset FROM public.media_assets WHERE id = p_asset_id FOR UPDATE;
  SELECT * INTO queued FROM public.media_gc_queue WHERE asset_id = p_asset_id FOR UPDATE;
  IF NOT FOUND OR queued.claim_token IS DISTINCT FROM p_claim_token OR asset.id IS NULL OR asset.state <> 'deleting' THEN
    RETURN jsonb_build_object('ok', false, 'error', jsonb_build_object('code', 'conflict', 'status', 409));
  END IF;
  UPDATE public.media_gc_queue SET claim_token = NULL, claim_expires_at = NULL,
    next_attempt_at = now() + make_interval(secs => p_seconds), last_error = 'quarantine',
    quarantined_at = coalesce(quarantined_at, now())
    WHERE asset_id = p_asset_id;
  RETURN jsonb_build_object('ok', true, 'data', jsonb_build_object(
    'assetId', p_asset_id, 'nextAttemptAt', now() + make_interval(secs => p_seconds)));
END $$;

-- Queue a batch of assets the caller found unreferenced in the graph. Each is
-- queued only if it exists, is not already `deleting`/`deleted`, and Postgres
-- holds no live reference to it (a copy lease, an avatar). The queue row is due
-- at p_not_before (or earlier if it was already queued). Per-asset outcome:
-- `queued`, `postgres_referenced`, `deleting`, `deleted`, `not_found`.
CREATE OR REPLACE FUNCTION public.media_enqueue_unreferenced(p_asset_ids uuid[], p_not_before timestamptz DEFAULT now())
RETURNS jsonb LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  outcome jsonb := '{}'::jsonb;
  candidate record;
  asset public.media_assets%ROWTYPE;
  due timestamptz := coalesce(p_not_before, now());
BEGIN
  IF p_asset_ids IS NULL OR cardinality(p_asset_ids) > 1000 THEN
    RETURN jsonb_build_object('ok', false, 'error', jsonb_build_object('code', 'invalid_input', 'status', 400));
  END IF;
  FOR candidate IN
    SELECT ids.id AS asset_id, a.owner_id
      FROM (SELECT DISTINCT id FROM unnest(p_asset_ids) u(id) WHERE id IS NOT NULL) ids
      LEFT JOIN public.media_assets a ON a.id = ids.id
     ORDER BY a.owner_id NULLS LAST, ids.id
  LOOP
    IF candidate.owner_id IS NULL THEN
      outcome := outcome || jsonb_build_object(candidate.asset_id::text, 'not_found');
      CONTINUE;
    END IF;
    PERFORM sharing_private.lock_accounts(candidate.owner_id);
    PERFORM sharing_private.media_lock_asset(candidate.asset_id);
    SELECT * INTO asset FROM public.media_assets WHERE id = candidate.asset_id FOR UPDATE;
    IF NOT FOUND THEN
      outcome := outcome || jsonb_build_object(candidate.asset_id::text, 'not_found');
    ELSIF asset.state IN ('deleting', 'deleted') THEN
      outcome := outcome || jsonb_build_object(candidate.asset_id::text, asset.state);
    ELSIF sharing_private.media_has_live_refs(asset.id) THEN
      outcome := outcome || jsonb_build_object(candidate.asset_id::text, 'postgres_referenced');
    ELSE
      INSERT INTO public.media_gc_queue (asset_id, next_attempt_at) VALUES (asset.id, due)
        ON CONFLICT (asset_id) DO UPDATE SET next_attempt_at = LEAST(public.media_gc_queue.next_attempt_at, EXCLUDED.next_attempt_at);
      outcome := outcome || jsonb_build_object(candidate.asset_id::text, 'queued');
    END IF;
  END LOOP;
  RETURN jsonb_build_object('ok', true, 'data', jsonb_build_object('outcomes', outcome));
END $$;

-- An earlier draft of this migration (never deployed) had a two-argument
-- release; drop it so re-running leaves one function, not an overload.
DROP FUNCTION IF EXISTS public.media_release_claim(uuid, uuid);

REVOKE ALL ON FUNCTION public.media_claim_gc_queued(integer, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.media_release_claim(uuid, uuid, boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.media_defer_claim(uuid, uuid, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.media_enqueue_unreferenced(uuid[], timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.media_claim_gc_queued(integer, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.media_release_claim(uuid, uuid, boolean) TO service_role;
GRANT EXECUTE ON FUNCTION public.media_defer_claim(uuid, uuid, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.media_enqueue_unreferenced(uuid[], timestamptz) TO service_role;
COMMIT;
