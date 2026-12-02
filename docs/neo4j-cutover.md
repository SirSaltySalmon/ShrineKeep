# Neo4j cutover runbook

The one-way switch of ShrineKeep's domain data from Supabase Postgres to Neo4j (Aura). Run the steps in order, one person at the keyboard, and tick each one off. Every command that reaches production is written out; nothing in this runbook runs on its own.

**There is no way back except restoring the Postgres dump taken in step 4.** After step 13, writes land only in the graph; Postgres falls behind from that moment and is emptied in step 15.

Conventions used below:

- `$PROD_PG` is the London database connection string (session pooler, the `postgres` role), exported in the shell, never typed on a command line or pasted anywhere.
- Commands with `--target env` run from the main checkout with `node --env-file=.env.local --import tsx ...`, where `.env.local` holds the Aura credentials (`NEO4J_URI`, `NEO4J_USERNAME`, `NEO4J_PASSWORD`, `NEO4J_DATABASE`). The scripts never print credentials or row contents.
- "Redeploy" means a fresh production build on Vercel after changing environment variables. `NEXT_PUBLIC_*` values are baked into the browser bundle at build time, so a variable change without a rebuild does nothing for the browser.

## 1. Prerequisites

- [ ] **Aura Free, accepted as it is (owner's decision, 2026-12-02).** The data is far below the tier's size limit. What the tier costs:
  - It pauses after 72 hours without a write, and a paused instance does not resolve: every read in neo4j mode fails until someone presses Resume in the Aura console. The daily sweep cron writes a heartbeat (`lib/graph/heartbeat.ts`) so this should not happen; **check that `/api/judge/sweep` is scheduled in the deployed `vercel.json` and that its response has no `heartbeat_failed`.** Three missed runs in a row pause the instance.
  - A paused instance is deleted after 30 days, and a deleted instance cannot be recovered.
  - No scheduled backups: one on-demand snapshot at a time, taken by hand in the console. **Take one right after step 8.** No scheduled export is set up; after the switch that snapshot and the dump from step 4 are the only copies, and both go stale. Revisit when the app grows.
  - Point an uptime monitor at `/api/health`: it answers `degraded` (503) when the graph is paused.
- [ ] **All seven cutover PRs are merged** into the deployed branch: one GC path (U1), releasing references queues assets (U2), every account deletion reaches the purge (U3), one record for the profile (U4), this kit (U5), graph runtime resilience (U6), hygiene and CI (U7).
- [ ] **The storage gate checks the marker.** Every path that queues or deletes stored files on the graph's word goes through `graphOwnsStorage()` (`lib/data/rpc/neo4j/media_gc_graph.ts`): `GRAPH_OWNS_STORAGE=true` **and** the cutover marker. That covers the claim handler, reconcile, releases, upload discard, the owner purge and the moderator purge. Without the marker a wrong or empty graph would make every image look unreferenced.
- [ ] **The additive migrations are applied to London** (`supabase db push` showed exactly the new migrations, nothing else). They change no behaviour in supabase mode.
- [ ] `npm run graph:verify` passed against a local copy of production (`scripts/graph/snapshot-real.ts`, then `npm run graph:import -- --pg <local real url>`). This is the rehearsal: the real run below must look the same.
- [ ] `/api/health` on production answers `ok`.
- [ ] A maintenance window is announced. Users see the 503 message from step 2 while it runs.

## 2. Freeze writes

Two locks, because in supabase mode the browser writes to Postgres directly and the server routes are only half of the writers.

**a. Server routes.** Set `WRITES_FROZEN=true` in the production environment and redeploy. Every route that writes domain data then answers `503` with "ShrineKeep is read-only for a few minutes while we move your data…" and `Retry-After: 300`. Session routes get this from `requireMutableUser()`; the ones that authenticate another way (social mutations, box sharing, profile settings, sandbox entry and restart, moderator ban and storage purge) check `writesFrozen()` themselves. `lib/judge/writes-frozen.test.ts` fails the build when a write route has neither, and lists the routes that need no guard (reads sent as POST, Supabase Auth, billing) with the reason.

Sign-up, sign-in and billing keep working during the window: they write only tables that stay in Supabase. Spot-check one frozen route with a test account before going on.

**b. Direct browser writes.** First record the grants you are about to remove, so the rollback restores exactly them:

```sql
SELECT table_name, grantee, string_agg(privilege_type, ', ' ORDER BY privilege_type) AS privileges
FROM information_schema.role_table_grants
WHERE table_schema = 'public'
  AND grantee IN ('anon', 'authenticated')
  AND table_name IN ('boxes', 'items', 'tags', 'item_tags', 'value_history', 'photos',
                     'social_friendships', 'user_blocks', 'social_notifications')
GROUP BY table_name, grantee ORDER BY table_name, grantee;
```

Save that output. Then:

```sql
REVOKE INSERT, UPDATE, DELETE ON
  public.boxes, public.items, public.tags, public.item_tags, public.value_history, public.photos,
  public.social_friendships, public.user_blocks, public.social_notifications
FROM anon, authenticated;
```

`SECURITY DEFINER` functions still write as their owner. Before the window, check that every browser-side `.rpc(...)` call that writes domain data is either behind a server route (and so frozen) or harmless for the few minutes of the window.

**Rollback for an aborted cutover** (any step before 13): remove `WRITES_FROZEN` and redeploy, then put back exactly what the saved output listed. With Supabase's defaults that is:

```sql
GRANT INSERT, UPDATE, DELETE ON
  public.boxes, public.items, public.tags, public.item_tags, public.value_history, public.photos,
  public.social_friendships, public.user_blocks, public.social_notifications
TO authenticated;
```

(plus `anon` if the saved output listed it). If the graph was already imported, leave it: the importer refuses nothing until the marker exists, so the next attempt starts from step 5 with `--wipe-all`.

## 3. Legacy-asset backfill on production

Every image the graph will reference needs a `media_assets` row, so the garbage collector can decide on it by asset id.

```
npm run graph:backfill-assets -- --pg "$PROD_PG"
```

It walks legacy photos and avatars with a keyset cursor, calls `media_register_legacy_photo` / `media_register_legacy_avatar` once per row, carries on past failures, and prints counts and error codes only. It exits 1 if any row failed. A failure is not a blocker: those photos keep their owner-prefixed `storage_path`, and the collector also finds a reference by path under the owner. Note the failure counts in the log. It is safe to run again.

(Do not use the SQL batch function `media_backfill_legacy_assets` here: it re-reads candidates without a cursor, so once one batch fails it returns the same failures forever.)

## 4. Postgres dump

To a dated folder outside the repository. This dump is the only way back.

```
npx supabase db dump --linked --role-only -f <dir>/roles.sql
npx supabase db dump --linked -f <dir>/schema.sql
npx supabase db dump --linked --data-only --use-copy -f <dir>/data.sql
```

Check that all three files exist and that `data.sql` is not tiny. It holds emails and private content: never commit, print or upload it anywhere but your backup store.

## 5. Apply the graph schema

```
node --env-file=.env.local --import tsx scripts/graph/apply-schema.ts --target env
```

Idempotent.

## 6. Import into the empty graph

```
GRAPH_IMPORT_PG_URL="$PROD_PG" node --env-file=.env.local --import tsx scripts/graph/import.ts --target env
```

The script refuses a graph that carries the cutover marker (no override), and refuses a full import into a graph that is not empty. If a rehearsal left nodes behind and you are sure this is the right instance, add `--wipe-all` (deletes every node first; never the marker, and the marker makes it refuse anyway). It prints per-type counts when done.

## 7. Verify

```
GRAPH_VERIFY_PG_URL="$PROD_PG" node --env-file=.env.local --import tsx scripts/graph/verify.ts --target env
```

The script connects to Postgres in UTC (the library refuses any other session time zone, which would make every timestamp differ). It compares counts per table and label, and a content hash per user of everything they own plus the social rows that touch them (friendships, pending requests, blocks, notifications). It must end with `VERIFY OK` and exit 0. On a mismatch it names the sections that differ (`boxes: 3 user(s)`); `--show-ids` lists the user ids. Fix the cause and repeat from step 6 with `--wipe-all`; do not go on with a mismatch.

The two `info:` lines do not fail the run: "photos with an owner path but no asset_id" are the backfill failures from step 3 (the collector finds them by path), and "stored objects with no media_assets row" are files no registry row describes (the collector never deletes those; they can be cleaned up by hand later).

Take an on-demand Aura snapshot now.

## 8. Write the cutover marker

```
node --env-file=.env.local --import tsx scripts/graph/write-cutover-marker.ts --target env --write --yes
```

One node, `(:CutoverMarker {id: "cutover", at: datetime()})`. From now on the importer refuses this graph, and the graph may delete stored files once `GRAPH_OWNS_STORAGE=true` (both conditions are required). Without `--write` the script only reports whether the marker is there.

## 9. Switch the app to the graph

Set `DATA_BACKEND=neo4j` and `NEXT_PUBLIC_DATA_BACKEND=neo4j` in production, keep `WRITES_FROZEN=true`, and **redeploy**. Open the dashboard, a public profile and a wishlist link and check they show the same data as before. `/api/health` must answer `ok` (it checks the graph schema in neo4j mode).

## 10. Remove the old collector from production

Deleting it from the repository does not remove it from the project.

```
npx supabase functions delete media-gc --project-ref <london ref>
```

and in the SQL editor:

```sql
SELECT cron.unschedule('shrinekeep-media-gc') WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'shrinekeep-media-gc');
```

If `pg_cron` is not installed, the second statement errors harmlessly: there was no job.

## 11. Make a forgotten unrouted caller fail loudly

The old claim function reads only Postgres, where graph-only photos look unreferenced. Nothing should call it now; make sure nothing can:

```sql
REVOKE EXECUTE ON FUNCTION public.media_claim_gc(integer) FROM service_role;
```

## 12. Clear held queue rows

The old graph handler parked referenced assets for 30 days with `last_error = 'graph_referenced'`. The new collector releases referenced assets instead, so these rows are stale:

```sql
DELETE FROM public.media_gc_queue WHERE last_error = 'graph_referenced';
```

## 13. Let the graph own storage, and lift the freeze

Only now, with verify passed (step 7) and the marker written (step 8): set `GRAPH_OWNS_STORAGE=true`, remove `WRITES_FROZEN`, and redeploy. Keep the table grants revoked (step 2b): nothing in neo4j mode writes those tables, and they are emptied next.

From here the daily `/api/media/gc` cron reconciles (queues `ready` item-photo assets the graph does not reference) and drains the queue. Until step 15, Postgres rows still count as references in the collector's re-check, so nothing is deleted on Postgres's word in the meantime, only delayed.

Watch the first runs of `/api/media/gc`: if reconcile reports its circuit breaker (it would queue more than 2% of what it scanned, and more than 50), stop and investigate before anything else. The breaker does not clear by itself: while the backlog is that large every run trips it again and queues nothing, so a real backlog (for example images released long before the cutover) has to be reviewed and queued by hand, or the limit raised for one run.

Files that were never registered in `media_assets` are invisible to the collector: nothing queues or deletes them. Step 3 registers them, which is why it comes before this step; whatever step 3 reported as failed stays in the bucket until it is dealt with by hand.

A moderator storage purge of a live account now reports 0 photos deleted: the files are quarantined and go on the next daily run.

## 14. Smoke test

Create, edit, move and delete an item with a photo on a test account; delete a box; send and accept a friend request between two test accounts; check a public link. Then let the app run for a day before step 15.

## 15. Empty the domain tables

```sql
TRUNCATE public.photos, public.value_history, public.item_tags, public.items, public.tags, public.boxes,
         public.social_notifications, public.user_blocks, public.social_friendships;
```

**TRUNCATE, never DELETE or DROP:**

- `DELETE FROM public.photos` fires the row triggers `media_photos_queue_delete` / `media_photos_queue_update`, which queue every image for deletion: with the graph still referencing them, that is a mass deletion waiting on the collector's graph check, and the sharing revision triggers fire on every row of every table.
- `DROP` breaks `media_has_live_refs` and the other SQL functions that still read these tables (and the avatar path through `public_profiles`).
- `TRUNCATE` fires neither row triggers nor (on this schema) any `TRUNCATE` trigger, and keeps the tables and functions valid.

No `CASCADE`: if the statement fails naming another table (for example the legacy `wish_list_items`, which references `items`), check that table's row count; the legacy `friendships`, `wish_lists` and `wish_list_items` tables are not read by the app and were not imported. Add a table to the list only if it is empty or you have exported it.

Then reset the sharing columns the graph now owns, so that a profile node re-created from Postgres (`lib/graph/ensure-user.ts` copies them when a node is missing) starts private instead of with whatever the account had at the freeze:

```sql
UPDATE public.user_settings
SET wishlist_link_enabled = false, wishlist_share_token = NULL,
    root_collection_visibility = 'private', root_share_financials = false,
    root_wishlist_visibility = 'private', profile_share_style = false;
```

(Check the column defaults in the migrations first and use those values if they differ.)

Dead columns left behind (harmless; drop them in a later, separate migration once nothing reads them): the sharing columns of `user_settings` (`wishlist_link_enabled`, `wishlist_share_token`, `root_collection_visibility`, `root_share_financials`, `root_wishlist_visibility`, `profile_share_style`), `public_profiles.bio`, `users.sharing_revision`.

## What stays in Supabase, and why

| Kept | Why |
|---|---|
| Auth, email | Supabase Auth is the identity provider; the graph has no credentials. |
| Storage buckets | The image files themselves. |
| `users` | Account row: username, display name copy (layouts and emails read it), avatar URL, sandbox and moderation flags. `auth.users` cascades into it, and the account-purge trigger hangs off it. |
| `subscriptions` | Stripe webhooks and billing. |
| `media_assets`, `media_gc_queue`, `media_asset_leases`, `copy_jobs` | The media registry and deletion queue. They need transactions with storage bookkeeping; an asset node in the graph would be a second copy with no transaction across the two stores. The graph decides only *whether an asset is referenced*. |
| `public_profiles` | Avatar registry link (`avatar_asset_id`); avatars are decided by Postgres alone. |
| `user_settings` (theme columns) | Colours, fonts, radius, UI flags. |
| `sandbox_purge_queue` | Every account deletion (sandbox expiry, ban, deletion from the dashboard or a cascade from auth) queues the account here; the daily sweep purges the graph, then storage. A row with `graph_purged_at` set has had its graph purged and waits only for storage, because the graph did not own storage yet; it is finished after step 13. |

## Known consequences

- **A deleted account stays publicly readable until the daily sweep** (`/api/judge/sweep`) purges its graph, unless it went through ban or sandbox deletion, which purge at once. Deleting a user in the Supabase dashboard only queues the purge.
- **No way back except the dump.** Switching `DATA_BACKEND` back to `supabase` after step 13 serves Postgres as it was at the freeze (and, after step 15, nothing). To roll back: restore the dump from step 4 into a fresh project or the same one, accept that every write since step 13 is lost, set both backend variables to `supabase`, and redeploy.
- **A paused Aura instance takes the app's data offline.** If `/api/health` is `degraded` and the Aura console shows the instance paused, resume it there; no data is lost by a pause. Then find out why the sweep cron stopped beating.
- **The importer can never run against the production graph again.** Fixing data afterwards is a targeted Cypher change or a restore from an Aura snapshot.
