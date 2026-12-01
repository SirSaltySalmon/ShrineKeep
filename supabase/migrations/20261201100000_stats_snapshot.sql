-- Owner stats snapshot: the dashboard's stats in one statement.
--
-- The dashboard charts value over time for the whole collection, for every box
-- (with the boxes nested in it) and as a sparkline on every box card. It used
-- to read every collection item and every value_history row through PostgREST,
-- a thousand rows per request, and add them up in JavaScript.
--
-- public.stats_snapshot returns what those charts are computed from instead:
-- the caller's box tree and, for each box, the daily change in value of that
-- box's own items. The app adds up the boxes of a scope (lib/stats/stats-
-- snapshot.ts), so the result's size follows boxes and days, not items.
--
-- The rules are those of lib/stats/stats-aggregate.ts, and
-- lib/data/stats/stats.graph.test.ts fails when the two disagree:
--   * days are UTC calendar days;
--   * an item is worth its last record of a day (latest recorded_at, then
--     highest id) from that day until its next record;
--   * an item with no value history counts at its current value on every day
--     ("base");
--   * an item whose history starts later counts as 0 until then, unless that
--     start is after p_today: from p_today until its first record it counts at
--     its current value;
--   * wishlist items never count.
--
-- Three answers:
--   {"unchanged": true}  the caller already holds this revision (p_have_revision);
--   {"too_large": true}  more than p_max_rows items plus value records;
--   the snapshot         revision, boxes, and aggregates: one entry per box id
--                        ('' for items in no box) holding
--                        [items, current value, acquisition total, base,
--                         [[day, change], ...], [[date, amount], ...]]
--                        with every amount in whole cents.
--
-- Security definer, and why that is safe here. The function reads only rows
-- whose owner is auth.uid(): every statement below filters on v_user, which no
-- argument can influence, and a caller with no user (anon, service_role) is
-- refused. Running as the definer skips row-level security on purpose: the
-- value_history policy is an EXISTS against items evaluated for every row, and
-- this function reads every value_history row of the collection. The explicit
-- owner filter gives the same rows as the policies would. It writes nothing.
BEGIN;

CREATE FUNCTION public.stats_snapshot(
  p_today date,
  p_max_rows integer DEFAULT 1000000,
  p_have_revision text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_user uuid := (SELECT auth.uid());
  v_revision text;
  v_rows bigint;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'stats_snapshot requires a signed-in user' USING ERRCODE = '28000';
  END IF;

  SELECT u.sharing_revision::text INTO v_revision FROM public.users u WHERE u.id = v_user;
  IF p_have_revision IS NOT NULL AND v_revision = p_have_revision THEN
    RETURN jsonb_build_object('unchanged', true, 'revision', v_revision);
  END IF;

  SELECT (SELECT count(*) FROM public.items i WHERE i.user_id = v_user AND NOT i.is_wishlist)
       + (SELECT count(*)
          FROM public.value_history v
          JOIN public.items i ON i.id = v.item_id
          WHERE i.user_id = v_user AND NOT i.is_wishlist)
    INTO v_rows;
  IF v_rows > p_max_rows THEN
    RETURN jsonb_build_object('too_large', true, 'revision', v_revision);
  END IF;

  RETURN (
    WITH its AS MATERIALIZED (
      SELECT i.id, i.box_id, coalesce(i.current_value, 0) AS current_value,
             i.acquisition_date, coalesce(i.acquisition_price, 0) AS acquisition_price
      FROM public.items i
      WHERE i.user_id = v_user AND NOT i.is_wishlist
    ),
    -- The last record of each item on each UTC day.
    day_last AS MATERIALIZED (
      SELECT DISTINCT ON (v.item_id, (v.recorded_at AT TIME ZONE 'UTC')::date)
             v.item_id, (v.recorded_at AT TIME ZONE 'UTC')::date AS d, v.value
      FROM public.value_history v
      JOIN its ON its.id = v.item_id
      ORDER BY v.item_id, (v.recorded_at AT TIME ZONE 'UTC')::date, v.recorded_at DESC, v.id DESC
    ),
    steps AS MATERIALIZED (
      SELECT dl.item_id, dl.d, dl.value,
             lag(dl.value) OVER (PARTITION BY dl.item_id ORDER BY dl.d) AS previous,
             row_number() OVER (PARTITION BY dl.item_id ORDER BY dl.d) AS n
      FROM day_last dl
    ),
    changes AS (
      SELECT its.box_id, s.d,
             s.value - CASE
               WHEN s.n > 1 THEN s.previous
               WHEN s.d > p_today THEN its.current_value
               ELSE 0
             END AS change
      FROM steps s
      JOIN its ON its.id = s.item_id
      UNION ALL
      -- History that starts after today: the item counts at its current value from today.
      SELECT its.box_id, p_today, its.current_value
      FROM steps s
      JOIN its ON its.id = s.item_id
      WHERE s.n = 1 AND s.d > p_today
    ),
    box_days AS (
      SELECT c.box_id, c.d, sum(c.change) AS change FROM changes c GROUP BY c.box_id, c.d
    ),
    box_day_lists AS (
      SELECT bd.box_id,
             jsonb_agg(jsonb_build_array(to_char(bd.d, 'YYYY-MM-DD'), (bd.change * 100)::bigint) ORDER BY bd.d) AS days
      FROM box_days bd
      GROUP BY bd.box_id
    ),
    box_acquisition_lists AS (
      SELECT a.box_id,
             jsonb_agg(jsonb_build_array(to_char(a.d, 'YYYY-MM-DD'), (a.amount * 100)::bigint) ORDER BY a.d) AS acquisitions
      FROM (
        SELECT its.box_id, its.acquisition_date AS d, sum(its.acquisition_price) AS amount
        FROM its
        WHERE its.acquisition_date IS NOT NULL
        GROUP BY its.box_id, its.acquisition_date
      ) a
      GROUP BY a.box_id
    ),
    box_totals AS (
      SELECT its.box_id,
             count(*) AS items,
             sum(its.current_value) AS current_value,
             sum(its.acquisition_price) AS acquisition,
             -- Items with no value history count at their current value on every day.
             coalesce(sum(its.current_value) FILTER (WHERE first.item_id IS NULL), 0) AS base
      FROM its
      LEFT JOIN steps first ON first.item_id = its.id AND first.n = 1
      GROUP BY its.box_id
    )
    SELECT jsonb_build_object(
      'revision', v_revision,
      'boxes', coalesce((
        SELECT jsonb_agg(jsonb_build_object('id', b.id, 'parent_box_id', b.parent_box_id))
        FROM public.boxes b WHERE b.user_id = v_user), '[]'::jsonb),
      'aggregates', coalesce((
        SELECT jsonb_object_agg(
          coalesce(t.box_id::text, ''),
          jsonb_build_array(
            t.items,
            (t.current_value * 100)::bigint,
            (t.acquisition * 100)::bigint,
            (t.base * 100)::bigint,
            coalesce(d.days, '[]'::jsonb),
            coalesce(a.acquisitions, '[]'::jsonb)
          )
        )
        FROM box_totals t
        LEFT JOIN box_day_lists d ON d.box_id IS NOT DISTINCT FROM t.box_id
        LEFT JOIN box_acquisition_lists a ON a.box_id IS NOT DISTINCT FROM t.box_id), '{}'::jsonb)
    )
  );
END
$$;

COMMENT ON FUNCTION public.stats_snapshot(date, integer, text) IS
  'The caller''s box tree and each box''s daily value changes, for the dashboard stats (lib/stats/stats-snapshot.ts). Read-only; definer, reads only rows owned by auth.uid().';
REVOKE ALL ON FUNCTION public.stats_snapshot(date, integer, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.stats_snapshot(date, integer, text) TO authenticated, service_role;

COMMIT;
