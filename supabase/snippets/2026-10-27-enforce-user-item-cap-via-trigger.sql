-- Supabase SQL editor snippet "Enforce User Item Cap via Trigger" (2026-10-27), copied from project laqupmdzmpyyvoyypsiz
BEGIN;

REVOKE UPDATE ON public.users FROM PUBLIC, anon, authenticated;
GRANT UPDATE (name, avatar_url, updated_at) ON public.users TO authenticated;

CREATE FUNCTION sharing_private.enforce_item_cap() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_cap integer;
  v_count integer;
BEGIN
  IF current_user IN ('postgres', 'service_role', 'supabase_admin') THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NOT OLD.is_wishlist AND NEW.user_id = OLD.user_id THEN
    RETURN NEW;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.subscriptions s
    WHERE s.user_id = NEW.user_id
      AND (s.status = 'active'
        OR (s.status = 'past_due' AND now() <= s.current_period_end + interval '7 days'))
  ) THEN
    RETURN NEW;
  END IF;
  SELECT greatest(coalesce(u.grandfathered_item_count, 0), 100) INTO v_cap
  FROM public.users u WHERE u.id = NEW.user_id FOR UPDATE;
  v_cap := coalesce(v_cap, 100);
  SELECT count(*) INTO v_count FROM public.items i
  WHERE i.user_id = NEW.user_id AND NOT i.is_wishlist;
  IF v_count >= v_cap THEN
    RAISE EXCEPTION 'item_limit_reached:%:%', v_count, v_cap USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION sharing_private.enforce_item_cap() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER enforce_item_cap BEFORE INSERT OR UPDATE OF is_wishlist, user_id ON public.items
  FOR EACH ROW WHEN (NOT NEW.is_wishlist) EXECUTE FUNCTION sharing_private.enforce_item_cap();

COMMIT;
