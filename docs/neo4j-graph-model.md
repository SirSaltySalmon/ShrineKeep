# Neo4j experiment: graph model and conventions

Branch `experiment/neo4j`. ShrineKeep's domain data can be served from Neo4j instead of Supabase Postgres, selected by `DATA_BACKEND=supabase|neo4j` (and `NEXT_PUBLIC_DATA_BACKEND` for the browser). The default is `supabase` and behaves exactly as before.

**Stays on Supabase in both modes:** auth, storage buckets (images), `subscriptions`/Stripe, theme and UI settings (`user_settings` colours, fonts, radius, flags), the media asset registry and its GC queue, cron.

**Neo4j mode is experiment grade.** Postgres enforces ownership with RLS and invariants with triggers. Neo4j has neither, so the application code in this branch is the only guard.

## Running it locally

```
npm run bench:up        # Postgres 17 + PostgREST + Neo4j 2026.10 in Docker (bench/docker-compose.yml)
npm run bench:schema    # build the local Postgres from supabase/schema.sql + migrations + indexes.sql
npm run graph:schema    # constraints and indexes in the local Neo4j
npm run bench:seed -- --scale s|m|l|all
npm run test:graph [-- path]     # *.graph.test.ts against the local stack
npm run bench -- --scale s [--scenario name]
```

Local ports: Postgres `127.0.0.1:15432`, PostgREST `15433`, Neo4j Bolt `17687` (browser `17474`). Credentials are throwaway values in `lib/graph/testing/env.ts`. Tests and benchmarks never read `.env.local` and never reach the hosted project or Aura.

## Graph model

Property names are the SQL column names. Foreign keys are relationships, not properties (except `user_id`, kept on owned nodes so every query can anchor on the owner through an index). Timestamps are native `datetime`, dates native `date`, money is a float, audiences are the strings `private` < `friends` < `public`.

| Label | Properties | From table |
|---|---|---|
| `User` | `id`, `username`, `name`, `avatar_url`, `grandfathered_item_count`, `is_sandbox`, `sandbox_expires_at`, `public_access_disabled_at`, `sharing_revision`, `created_at`, `updated_at`; sharing: `root_collection_visibility`, `root_share_financials`, `root_wishlist_visibility`, `wishlist_link_enabled`, `wishlist_share_token`, `profile_share_style`, `bio`, `avatar_asset_id`; internal: `lock_nonce` | `users` + sharing columns of `user_settings` + `public_profiles`. Never `email`. |
| `Box` | `id`, `user_id`, `name`, `description`, `position`, `collection_visibility`, `share_financials`, `wishlist_visibility`, `created_at`, `updated_at` | `boxes` |
| `Item` | `id`, `user_id`, `name`, `description`, `thumbnail_url`, `current_value`, `acquisition_date`, `acquisition_price`, `is_wishlist`, `expected_price`, `position`, `wishlist_detached_visibility`, `created_at`, `updated_at` | `items` |
| `Tag` | `id`, `user_id`, `name`, `color`, `created_at`, `updated_at` | `tags` |
| `Photo` | `id`, `url`, `storage_path`, `asset_id`, `is_thumbnail`, `uploaded_at` | `photos` (`asset_id` points at `media_assets` in Postgres) |
| `ValuePoint` | `id`, `value`, `recorded_at` | `value_history` |
| `Notification` | `id`, `recipient_id`, `actor_id`, `kind`, `event_id`, `created_at`, `read_at`, `resolved_at` | `social_notifications` |

| Relationship | Meaning | Replaces |
|---|---|---|
| `(User)-[:OWNS]->(Box\|Item\|Tag)` | ownership | `user_id` |
| `(User)-[:ROOT_BOX]->(Box)` | top-level box | `parent_box_id IS NULL` |
| `(Box)-[:CHILD_OF]->(Box)` | child to parent | `parent_box_id` |
| `(Item)-[:IN_BOX]->(Box)` | item in a box | `items.box_id` |
| `(User)-[:ROOT_ITEM]->(Item)` | owned item in no box | `box_id IS NULL AND NOT is_wishlist` |
| `(Item)-[:WISHLIST_FOR]->(Box)` | wishlist target | `wishlist_target_box_id` |
| `(Item)-[:TAGGED]->(Tag)` | tag link | `item_tags` |
| `(Item)-[:HAS_PHOTO]->(Photo)` | | `photos.item_id` |
| `(Item)-[:HAS_VALUE]->(ValuePoint)` | | `value_history.item_id` |
| `(User)-[:FRIENDS_WITH {request_id, requested_by, version, created_at, accepted_at}]->(User)` | accepted friendship, stored from the lower user id to the higher, **matched without direction** | `social_friendships` accepted |
| `(User)-[:REQUESTED {request_id, version, created_at}]->(User)` | pending request, requester to target | `social_friendships` pending |
| `(User)-[:BLOCKS {created_at}]->(User)` | blocker to blocked | `user_blocks` |
| `(Notification)-[:TO]->(User)`, `(Notification)-[:FROM]->(User)` | recipient, actor | `social_notifications` |

A wishlist item with no target has neither `IN_BOX` nor `WISHLIST_FOR`. Schema (uniqueness constraints and indexes only, so it runs on Community and Aura): `lib/graph/schema.ts`. A unit may add labels or properties it alone uses; say so in the PR. Do not change the shared ones.

`revision` and `version` values are 64-bit. Return them with `toString(...)` and take them as strings with `toInteger($x)`; never pass them through a JavaScript number.

## Rules for every query

1. **Anchor on the acting user.** Start from `(:User {id: $userId})` or filter by `user_id: $userId`. A query that finds a node by `id` alone is a bug: there is no RLS behind it.
2. **Parameters only.** Never build Cypher from request values. Labels and relationship types are fixed strings.
3. **One round trip when possible.** Against Aura each round trip costs about 23 ms, and a managed transaction adds one for the commit. `readRows` / `writeRows` (auto-commit, one statement) are the default; `graphRead` / `graphWrite` are for work that needs application logic between statements. Fold counts and lookups into one statement with `COLLECT {}` / `COUNT {}` / `OPTIONAL MATCH` instead of several calls.
4. **Writes take the account lock first.** Start a single-statement write with `LOCK_AND_BUMP_OWNER` (or `LOCK_OWNER` when nothing visible changes); in `graphWrite` call `lockOwners(tx, ...ids)` first and `bumpSharingRevision` once. This replaces `sharing_private.lock_accounts` and the revision triggers. Two-account work (social) locks both ids through `lockOwners`.
5. **Bound traversals.** Use quantified relationships with labels and direction: `(b)-[:CHILD_OF]->+(ancestor:Box)`, `(b)<-[:CHILD_OF]-*(descendant:Box)`. No APOC.
6. **Same shapes out.** Return rows through `lib/graph/mappers.ts` (`mapBox`, `mapItem`, `mapItemWithEmbeds` + `ITEM_WITH_EMBEDS_RETURN`, `mapTag`, `mapPhoto`, `mapValuePoint`, `pgTimestamp`, `pgDate`) so callers get what PostgREST gives them. Write temporals as `datetime($iso)` / `date($ymd)`; new ids with `randomUUID()`; "now" with `datetime()`.
7. **Same errors out.** Throw `GraphDomainError("privacy_conflict")` or `GraphDomainError("item_limit_reached:<count>:<cap>")` where Postgres raises them; the existing mappers recognise the shape.
8. **Call `ensureGraphUser(userId)`** at the top of every neo4j-mode request, before any query.
9. **Never delete stored files in neo4j mode unless `graphMayDeleteStorage()` (from `lib/data/backend`) is true.** The graph is filled by copying from Postgres, so both stores reference the same image files; removing one because the graph no longer needs it breaks the photo in supabase mode. The same goes for queueing media assets for garbage collection.
10. TypeScript targets ES5: no `for...of` over `Map`/`Set` and no spreading them. Use `Array.from` and `forEach`.

Invariants the SQL triggers enforce and the Neo4j code must re-implement where it writes: a box's parent has the same owner; no cycles; a new box copies `collection_visibility`, `share_financials`, `wishlist_visibility` from its parent (or the user's root values); a reparented box is clamped to the narrower of its own and its new container's audience; widening a box beyond its container is `privacy_conflict`; narrowing a box clamps every wider descendant; `box_id` and wishlist target must be the owner's boxes; a wishlist retarget that widens the audience is `privacy_conflict`; deleting a box detaches wishlist items and stores the old audience in `wishlist_detached_visibility`; the free-tier item cap counts owned (non-wishlist) items.

## Two seams

**Data slices** (owner CRUD that goes through `.from()` today). Layout (any slice under `lib/data/`, for example `lib/data/tags/`, is a worked example):

```
lib/data/<slice>/types.ts      operations in domain terms
lib/data/<slice>/supabase.ts   today's query, moved here unchanged
lib/data/<slice>/neo4j.ts      the same operation in Cypher
lib/data/<slice>/index.ts      get<Slice>Data(supabase): picks by getDataBackend(), calls ensureGraphUser
lib/data/<slice>/*.graph.test.ts
```

Browser components that query Supabase directly keep doing so in supabase mode and call a server route in neo4j mode:

```
lib/data/<slice>/client.ts               if (getClientDataBackend() === "neo4j") fetch("/api/data/<slice>/...") else the existing supabase call
app/api/data/<slice>/.../route.ts        auth via createSupabaseServerClient().auth.getUser() (requireMutableUser() for writes), then the neo4j implementation
```

The route derives the user id from the session, never from the request.

**RPC handlers** (cross-owner reads, social, sharing, media, called through an injected `rpc(name, args)`). `getBackendRpc(service)` in `lib/data/rpc` already routes every such call site. To port an SQL function, replace the stub `lib/data/rpc/neo4j/<function_name>.ts`: it receives the SQL function's named arguments (`p_actor_id`, ...) and returns the same JSON the SQL function returns (`ok(...)` / `fail(code, status)` from `shared.ts`). Names without a file keep going to Postgres.

## Testing

`createParityWorld()` (`lib/graph/testing/world.ts`) gives fresh users that exist in both stores, a supabase-js client per user and one as `service_role` (through the local PostgREST, so RLS, triggers and SQL functions are the real ones), and `syncGraph()` to copy the users from Postgres into Neo4j with the production importer.

- **Reads:** seed in Postgres (`seedCollection` or SQL), `syncGraph()`, then assert the Neo4j implementation returns what the Supabase implementation returns. Embedded arrays (photos, tags) have no guaranteed order: sort before comparing.
- **Writes:** apply the write through the Supabase implementation, apply the same write through the Neo4j implementation to a freshly synced copy, then compare `comparableSnapshot(await snapshotPostgres(world, id))` with `comparableSnapshot(await snapshotGraph(id))`. Names in a fixture must be unique.
- **RPC handlers:** compare the handler's result with `world.service.rpc(name, args)` for guest, owner, friend, stranger and blocked viewers. Cursors and timestamps that depend on wall-clock time need normalising.
- Add the negative cases the SQL enforces. Isolate by the world's own users; never reset or restart the shared containers.

## Benchmark

`bench/scenarios/*.ts` default-export `defineScenario({...})` (or an array). Each has up to three contenders: `app` (what the code does today, through supabase-js and PostgREST), `sql` (the best single Postgres statement, sent directly), `cypher`. The runner checks all contenders return the same `normalize`d answer before timing, then interleaves timed calls. Worked example: `bench/scenarios/example-descendant-count.ts`. Synthetic data per scale: `bench/seed/generate.ts` (`focusUserId(scale)` owns the large collection).

First measurements on the local stack: an empty query costs about 0.8 ms on Postgres and 2.5 ms on Neo4j auto-commit (5.7 ms in a managed transaction), so on small data the fixed cost per call outweighs traversal speed. Fewer round trips matter more than the engine.

## State of the port (2026-12-01)

All 21 units are merged into `experiment/neo4j`. With `DATA_BACKEND=neo4j` these run on the graph: dashboard browsing; box create, rename, move, delete, copy and paste; item create, edit, move and delete; tags; owner stats and value history; search; the wishlist page; the agent context routes; the social functions; public profile, box, item, wishlist and stats reads; the sharing editor and owner sharing settings; image authorization; account deletion.

Labels added by units beyond the table above: `SocialRateLimit` (`(User)-[:HAS_RATE_LIMIT]->`) and `SocialReceipt` (`(User)-[:HAS_SOCIAL_RECEIPT]->`), used only by the social handlers.

Switches:

| Variable | Effect |
|---|---|
| `DATA_BACKEND=neo4j` | Serve the domain data from Neo4j. `next.config.js` passes the choice to the browser bundle. |
| `NEO4J_URI`, `NEO4J_USERNAME`, `NEO4J_PASSWORD`, `NEO4J_DATABASE` | The instance. |
| `GRAPH_OWNS_STORAGE=true` | Allow neo4j mode to queue and delete stored files. It takes effect only when the graph also carries the cutover marker (`lib/graph/cutover-marker.ts`); set it last in the cutover. |
| `WRITES_FROZEN=true` | Every route that writes domain data answers 503. Used only during the cutover. |

## Cutover readiness (2026-12-02)

Neo4j is becoming the main store; the switch is one way and follows `docs/neo4j-cutover.md`. What changed to make that safe:

- **Images.** The registry and deletion queue stay in Postgres; the graph decides whether a file is referenced. A released reference, a discarded upload, an owner purge and a daily reconcile pass put assets on the queue. The claim handler is the only gate that can delete: it checks the graph by `asset_id` (any owner) and by `storage_path` (same owner), and a `ready` file that looks unreferenced is quarantined and checked again on a later run. Avatars are decided by Postgres alone. All of it requires `GRAPH_OWNS_STORAGE=true` and the cutover marker.
- **Accounts.** A trigger on `public.users` queues every deleted account in `sandbox_purge_queue`; the daily sweep purges the graph, then storage. Ban purges at once, in the same order.
- **Profile.** In neo4j mode the `User` node is the record for display name, bio, share style, root audiences and the wishlist link and token. `users.name` in Postgres is a best-effort copy for layouts and emails. Avatars are written to Postgres first.
- **Runtime.** Auto-commit writes are retried only when the server reports a rollback. Graph failures are reported with the operation name and error code. `/api/health` checks the graph, Postgres and the graph schema.

Known limits of neo4j mode:

- **Not browser-tested end to end.** Every unit is covered by parity and integration tests against the real Postgres functions on the local stack, and CI runs them; the runbook's smoke test is the first full click-through.
- **Two stores can drift before the cutover.** The graph is filled by a copy (`npm run graph:import`). Writes in neo4j mode go to the graph only. Switching back and forth on live data is not supported, and after the cutover marker is written the importer refuses the graph.
- **Account flags are copied once.** `is_sandbox`, `sandbox_expires_at`, `public_access_disabled_at` and `grandfathered_item_count` reach the `User` node when it is created. After a manual SQL edit run `scripts/graph/sync-account-flags.ts`.
- **A deleted account stays publicly readable until the daily sweep**, unless it went through ban or sandbox deletion.
- **A public read can create the node of an account that exists but has never signed in.** It never creates one for an id with no account.
- **A settings save is not atomic across the two stores.** Theme and avatar changes are saved to Postgres before the graph write.
- **Files never registered in `media_assets` are never collected.** `npm run graph:backfill-assets` registers legacy ones.
- **Search returns at most 1000 matches**, as in supabase mode, with no notice past that.
- **Production runs on Aura Free.** It pauses after 72 hours without a write; the daily sweep cron writes a `(:Heartbeat)` node to prevent that. There are no scheduled backups or exports.
- **Locking is emulated** with a write lock on the `User` node; there is no row-level security behind the queries.
- **Small behavioural differences** from supabase mode are listed in each unit's PR (#6 to #26 and #35 to #41): mostly stricter input validation, all-or-nothing writes where Postgres can fail part-way, a revision counter that moves by exactly one, and box paste resolving image ids on the server.
