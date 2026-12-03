# ShrineKeep architecture

How the code is laid out today and how a request moves through it. The rules new code follows, and the layering the refactor is moving toward, are in [coding-standards.md](./coding-standards.md); this page does not repeat them. Where today's code differs from that target, this page says so.

## At a glance

- **Next.js 16 App Router** app (React 18, TypeScript). Pages and route handlers live in `app/`.
- **Supabase** provides auth, storage buckets, billing records and account rows in every configuration.
- **Domain data** (boxes, items, tags, value history, social graph, sharing) is served by **Supabase Postgres or Neo4j**, chosen at deploy time by `DATA_BACKEND`. See [Data backends](#data-backends).
- **TanStack Query** holds server state in the browser.
- Deployed on **Vercel**, with two daily crons.

## Layers today

```
app/**/page.tsx, *-client.tsx, components/**            UI (server and client components)
        │
lib/hooks/**, lib/data/*/client.ts, lib/*/client*.ts     client data access (TanStack Query, fetch, supabase-js in the browser)
        │  HTTP
app/api/**/route.ts                                      route handlers
        │
lib/services/**, lib/api/**,                             domain: rules and orchestration
lib/sharing/server, lib/social/server, lib/media/server
        │
lib/data/<domain>/**, lib/data/rpc                       data: one implementation per backend
        │
lib/graph/** (Neo4j driver, transactions)  ·  lib/supabase/** (supabase-js clients)
```

| Folder | What it holds |
|---|---|
| `app/api/**/route.ts` | Route handlers. Most authenticate with `requireMutableUser()` (writes) or `getRequestSession()` / `createSupabaseServerClient()` (reads), parse the body, call a service or domain function and build the `NextResponse`. `app/api/data/**` are read routes the browser uses in neo4j mode, where it cannot reach the store itself. |
| `lib/services/**` | Thin orchestration for boxes, items and the dashboard root (`load-dashboard-root.ts`, `move-items.ts`, ...). Parses request shapes and calls `lib/api`. |
| `lib/api/**` | Item and box operations: create, patch, move, delete, validation, item-cap errors. Several of these read `getDataBackend()` and call `lib/data/<domain>/{neo4j,supabase}.ts` directly. |
| `lib/data/<domain>/` | One folder per domain: `types.ts` (operations in domain terms), `supabase.ts`, `neo4j.ts`, and, where it exists, `index.ts` (picks the implementation) and `client.ts` (browser reads). Not every domain has all five files yet; `boxes`, `item-move`, `stats` and `tags` have no `index.ts`. |
| `lib/data/rpc` | `getBackendRpc(service)`: the `rpc(name, args)` transport the sharing, social and media cores use. See [RPC handlers](#rpc-handlers). |
| `lib/data/backend.ts` | `getDataBackend()`, `getClientDataBackend()`, `graphMayDeleteStorage()`. |
| `lib/graph` | Neo4j driver (`driver.ts`), read and write transactions with retry (`tx.ts`), `ensureGraphUser()`, schema (`schema.ts`, `schema-status.ts`), the Postgres-to-graph importer (`import/`), parity snapshots (`verify/`), the heartbeat and the cutover marker. |
| `lib/sharing` | Box and profile sharing: contracts, server read and mutation cores (`server/`), public reads for the browser (`client/`), presentation models, cache keys. |
| `lib/social` | Friends, requests, blocks, notifications: server cores and HTTP handlers (`server/`), browser client, query keys, invalidation. |
| `lib/media` | Photo and avatar upload, authorisation, presentation and the garbage collector (`server/gc-worker.ts`, `server/reconcile.ts`). |
| `lib/judge` | The judge sandbox (temporary accounts, purge) and the cutover write freeze. |
| `lib/webmcp` | Context and review helpers for the in-page AI agent tools (WebMCP); the tools are registered from `lib/hooks/use-agent-suggestions.ts` and `lib/hooks/use-webmcp-tool.ts`. |
| `lib/supabase` | `client.ts` (browser), `server.ts` (request-scoped, cookie session), `service.ts` (service role), `session.ts` (`getRequestSession()`). |
| `lib/moderation`, `lib/stripe`, `lib/monitoring` | Moderator actions, Stripe client, Sentry helpers (`startRouteSpan`, `captureRouteException`). |

### Where today differs from the target

The target in [coding-standards.md §2](./coding-standards.md#2-layers) has each domain's `index.ts` as the only reader of `getDataBackend()`, routes built from wrappers in `lib/http/`, and no upward imports. Today:

- `getDataBackend()` is read outside `lib/data`: in route handlers, `lib/api/*`, `lib/services/boxes/*`, `app/settings/page.tsx`, `app/wishlist/page.tsx` and a few other modules.
- `lib/data` imports from `lib/api` in places, while `lib/api` imports `lib/data/*/neo4j`.
- `lib/http/` does not exist yet. Routes call `requireMutableUser()` and build responses themselves.
- Some client components (for example `app/dashboard/dashboard-client.tsx`) still call `supabase.from(...)` directly.

These are being changed by the refactor (see [refactor-backlog.md](./refactor-backlog.md) and [code-smells.md](./code-smells.md) §3).

## Data backends

`lib/data/backend.ts` decides which store serves domain data.

| Function | Reads | Used by |
|---|---|---|
| `getDataBackend()` | `DATA_BACKEND`, falling back to `NEXT_PUBLIC_DATA_BACKEND` | Server code |
| `getClientDataBackend()` | `NEXT_PUBLIC_DATA_BACKEND` only (baked into the bundle at build time) | Browser code |
| `graphMayDeleteStorage()` | `GRAPH_OWNS_STORAGE === "true"` | Every neo4j-mode path that would delete a stored file |

Any value other than `neo4j` means `supabase`, which is the default. Set both variables to the same value; changing `NEXT_PUBLIC_DATA_BACKEND` needs a rebuild.

**On Supabase in both modes:** Supabase Auth and email, storage buckets, the `users` account row, `subscriptions`, the media registry and GC queue (`media_assets`, `media_gc_queue`, ...), `public_profiles`, the theme columns of `user_settings`, and `sandbox_purge_queue`. The full list with reasons is in [neo4j-cutover.md](./neo4j-cutover.md#what-stays-in-supabase-and-why).

**In neo4j mode:**

- The graph is reached only from the server. The driver (`lib/graph/driver.ts`) reads `NEO4J_URI`, `NEO4J_USERNAME`, `NEO4J_PASSWORD`, `NEO4J_DATABASE` (default `neo4j`) and `NEO4J_POOL_SIZE` (default 10), and keeps one pool per process.
- Every request calls `ensureGraphUser(userId)` before its first transaction; it creates the `User` node from the Supabase profile on first use.
- Browser reads that were direct supabase-js queries go through `lib/data/<domain>/client.ts` to `app/api/data/**` instead.
- `/api/health` also checks the graph schema.

Which mode production runs, and the switch procedure, are in [neo4j-cutover.md](./neo4j-cutover.md). The graph model and Cypher rules are in [neo4j-graph-model.md](./neo4j-graph-model.md).

### RPC handlers

The sharing, social and media cores take an `rpc(name, args)` function that returns `{ data, error }`, the shape of `service.rpc` in supabase-js. `getBackendRpc(service)` in `lib/data/rpc/index.ts` returns:

- in supabase mode, `service.rpc` itself (the SQL function runs in Postgres);
- in neo4j mode, a function that answers names listed in `lib/data/rpc/neo4j/registry.ts` from the graph (one lazily loaded file per SQL function name, returning the same JSON) and sends every other name to Postgres.

## Write freeze

`WRITES_FROZEN=true` makes every domain write answer 503 with `code: "writes_frozen"` and `Retry-After: 300`. It exists for the cutover window.

- `requireMutableUser()` in `lib/judge/require-mutable-user.ts` checks the freeze first, then the session, then that a sandbox account has not expired.
- Write routes that authenticate another way (social mutations, sharing, profile settings, judge entry, moderator actions) call `writesFrozen()` themselves.
- `lib/judge/writes-frozen.test.ts` scans every `app/api/**/route.ts` that exports `POST`, `PUT`, `PATCH` or `DELETE` and fails unless it uses one of the guards or is listed as exempt with a reason.

## Request flows

### Dashboard bootstrap

```mermaid
sequenceDiagram
  participant U as Browser
  participant P as app/dashboard/page.tsx
  participant SB as Supabase
  participant D as lib/data/dashboard
  participant G as Neo4j
  participant C as DashboardClient

  U->>P: GET /dashboard
  P->>SB: getRequestSession()
  par in parallel
    P->>SB: users, user_settings, subscription, item count
    P->>D: loadDashboardRootData()
    D->>SB: root boxes, items, tags (supabase mode)
    D->>G: root boxes, items, tags (neo4j mode)
    P->>D: owner sharing settings via getBackendRpc
  end
  P-->>C: render with initial props
  C->>C: seed TanStack Query cache
  Note over C: Folder opens: lib/data/dashboard/client.ts<br/>supabase-js (supabase mode) or /api/data/dashboard/* (neo4j mode)
```

### Paste items

```mermaid
sequenceDiagram
  participant U as UI
  participant R as /api/items/paste
  participant D as lib/api/create-item
  participant S as Store

  U->>R: POST items payload
  R->>R: requireMutableUser()
  R->>D: createItems(...)
  D->>S: cap check, inserts, tags, photos
  D-->>R: item ids + operations
  R-->>U: JSON result or error
```

### Move boxes

```mermaid
sequenceDiagram
  participant U as UI
  participant R as /api/boxes/move
  participant SV as lib/services/boxes/move-boxes
  participant D as lib/api/move-box
  participant S as Store

  U->>R: POST box ids + target parent
  R->>R: requireMutableUser()
  R->>SV: moveBoxesForUser(...)
  SV->>D: moveBoxes(...)
  D->>S: ownership check, cycle check, batch update
  D-->>R: moved count
  R-->>U: JSON result or error
```

### Edit an item in neo4j mode

```mermaid
sequenceDiagram
  participant U as UI
  participant R as PATCH /api/items
  participant F as requireMutableUser
  participant A as lib/api/patch-item
  participant N as lib/data/item-edit/neo4j
  participant G as Neo4j
  participant M as lib/data/media-release
  participant SB as Supabase

  U->>R: PATCH item patch
  R->>F: check freeze, session, sandbox
  F->>SB: auth.getUser(), sandbox row
  F-->>R: user
  R->>A: applyItemPatch(...)
  A->>A: getDataBackend() is neo4j
  A->>G: ensureGraphUser(userId)
  A->>N: applyGraphItemPatch(...)
  N->>G: writeRows (write transaction, owner lock)
  G-->>N: operations, released photos
  A->>M: releaseGraphPhotos (after the response)
  M->>SB: queue unreferenced assets for GC
  A-->>R: item id + operations
  R-->>U: JSON result
```

In supabase mode the same route calls `applySupabaseItemPatch` instead, which writes through supabase-js under RLS.

## Client data flow

- `components/query-provider.tsx` provides the `QueryClient`.
- Query keys come from factories: `lib/dashboard/query-keys.ts` (dashboard, everything carries the owner id), `lib/social/query-keys.ts`, `lib/sharing/cache-keys.ts`. Invalidation helpers sit beside them (`lib/dashboard/invalidate.ts`, `lib/social/invalidate.ts`).
- The server page renders the root folder; hooks such as `lib/hooks/use-server-seed.ts` and `use-dashboard-data.ts` seed and read the cache.
- `lib/query/persist` keeps part of the dashboard cache in IndexedDB across reloads (opened folders and the stats snapshot, never the root). `dashboard-persist.ts` is pure; `idb-store.ts` is the store; `components/dashboard-cache-persister.tsx` wires it in. Restored entries are marked invalidated and read again on first use.

## Request pipeline and scheduled work

- **`proxy.ts`** is Next 16's name for middleware. Here it only copies the path and URL into the `x-pathname` and `x-url` request headers for server components. It does not handle auth; pages and routes check the session themselves. It skips `api`, `_next/static`, `_next/image` and `favicon.ico`.
- **Crons** (`vercel.json`, both authenticated with `Authorization: Bearer $CRON_SECRET`):

| Path | Schedule (UTC) | Does |
|---|---|---|
| `/api/judge/sweep` | 04:00 daily | Purges queued deleted accounts (graph, then storage), and writes a graph heartbeat when Neo4j is configured |
| `/api/media/gc` | 05:00 daily | Media garbage collection |

  Locally, `MEDIA_GC_DEV_WAKEUP=true` makes `instrumentation.ts` call `/api/media/gc` every minute when not on Vercel.
- **Monitoring**: Sentry, configured in `instrumentation.ts`, `instrumentation-client.ts`, `sentry.server.config.ts` and `sentry.edge.config.ts`.

## Keeping this page current

Update this page in the same PR when a boundary or flow changes (coding-standards §11).
