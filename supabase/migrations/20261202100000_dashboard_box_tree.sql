-- Dashboard box tree: the caller's revision and every box they own, in one statement.
--
-- The dashboard reads the owner's whole box tree once and works out every
-- folder's boxes, the box counts and the breadcrumb chain from it in the
-- browser (lib/dashboard/box-tree.ts). It keeps the tree until an edit, and
-- then asks again with the revision it holds, so an unchanged tree costs one
-- small answer.
--
-- Through PostgREST that read took two round trips: the owner's
-- sharing_revision first, then the boxes. The order matters: read the other way
-- round, a write landing in between could leave the browser holding a revision
-- newer than its boxes, and the next "unchanged" would hide that write.
--
-- public.dashboard_box_tree does both in one round trip, and more exactly. It
-- is STABLE, so every statement in it reads the snapshot of the calling
-- statement: the revision and the boxes are from the same instant. Box writes
-- raise the revision by trigger in their own transaction, so a snapshot holds
-- both or neither.
--
-- Three answers:
--   {"unchanged": true}  the caller already holds this revision (p_have_revision);
--                        the boxes are not read;
--   {"too_large": true}  more than p_max_boxes boxes; only counted;
--   {"revision", "boxes"} every box, as `select *` gives it, ordered by
--                        position, created_at, id: the order of the paged read
--                        (loadSupabaseBoxTree, lib/data/dashboard/supabase.ts).
--
-- Invoker: the reads are the caller's own, under row-level security, and each
-- statement filters on auth.uid() as well. It writes nothing. A caller with no
-- user (anon, service_role) is refused; the app then reads in two steps as
-- before. lib/data/dashboard/dashboard.graph.test.ts fails when this function,
-- the two-step read and the Neo4j read disagree.
BEGIN;

CREATE FUNCTION public.dashboard_box_tree(
  p_max_boxes integer DEFAULT 5000,
  p_have_revision text DEFAULT NULL
) RETURNS json
LANGUAGE plpgsql STABLE SET search_path = '' AS $$
DECLARE
  v_user uuid := (SELECT auth.uid());
  v_revision text;
  v_boxes bigint;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'dashboard_box_tree requires a signed-in user' USING ERRCODE = '28000';
  END IF;

  SELECT u.sharing_revision::text INTO v_revision FROM public.users u WHERE u.id = v_user;
  IF p_have_revision IS NOT NULL AND v_revision = p_have_revision THEN
    RETURN json_build_object('unchanged', true, 'revision', v_revision);
  END IF;

  SELECT count(*) INTO v_boxes FROM public.boxes b WHERE b.user_id = v_user;
  IF v_boxes > p_max_boxes THEN
    RETURN json_build_object('too_large', true, 'revision', v_revision);
  END IF;

  -- Plain json, not jsonb: the rows are only printed, and json prints them as PostgREST does
  -- without first building a binary document of the whole tree.
  RETURN json_build_object(
    'revision', v_revision,
    'boxes', coalesce((
      SELECT json_agg(row_to_json(b) ORDER BY b.position, b.created_at, b.id)
      FROM public.boxes b
      WHERE b.user_id = v_user), '[]'::json)
  );
END
$$;

COMMENT ON FUNCTION public.dashboard_box_tree(integer, text) IS
  'The caller''s sharing revision and every box they own, from one snapshot, for the dashboard box tree (lib/dashboard/box-tree.ts). Read-only, invoker.';
REVOKE ALL ON FUNCTION public.dashboard_box_tree(integer, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.dashboard_box_tree(integer, text) TO authenticated, service_role;

COMMIT;
