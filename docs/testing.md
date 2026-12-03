# Testing ShrineKeep

What test suites exist, how to run them and how the existing tests are built. The rules for writing tests are in [coding-standards.md §9](./coding-standards.md#9-tests); this page does not repeat them.

## Suites

| Suite | Files | Command | Needs | In CI |
|---|---|---|---|---|
| Unit and route | 178 `*.test.ts` in `lib/`, `app/`, `components/` (1,579 tests) | `npm run test` (about 10 s) | Nothing | `unit` job |
| Graph integration | 41 `*.graph.test.ts` in `lib/`, `app/`, `bench/` (448 tests) | `npm run test:graph` | The local Docker stack | `graph` job |
| End-to-end | 2 Playwright specs in `e2e/` | `npm run test:e2e` | A running app | No |
| SQL | `supabase/tests/*.sql`, `*.mjs` | `npm run test:db:native` | Windows, PowerShell, local PostgreSQL binaries | No |

Counts are from 2026-12-03. CI (`.github/workflows/ci.yml`) also runs `typecheck` and `lint` jobs on every pull request.

## Commands

| Command | Does |
|---|---|
| `npm run test` | Unit and route tests once (`vitest.config.ts`) |
| `npm run test:watch` | Same, in watch mode |
| `npm run test:graph [-- path]` | Graph tests (`vitest.graph.config.ts`) |
| `npm run test:e2e` | Playwright (`playwright.config.ts`) |
| `npm run lint`, `npm run typecheck` | ESLint, `tsc --noEmit` |
| `npm run check` | Today: `npm run test`. Being extended by the refactor (see [refactor-backlog.md](./refactor-backlog.md)) to format check + lint + typecheck + unit tests |
| `npm run check:full` | lint + typecheck + test |
| `npm run format`, `npm run format:check` | Prettier write and check. Being introduced by the refactor |

Run `npm run check` before pushing.

## Unit and route tests

`vitest.config.ts` runs `lib/**/*.test.ts`, `app/**/*.test.ts` and `components/**/*.test.ts` in the `node` environment and excludes `*.graph.test.ts`. Component tests are being introduced by the refactor: they will use React Testing Library in jsdom and be named `*.test.tsx`.

**Route tests** (`app/api/**/route.test.ts`) import the handler and call it with a `Request`. Today each file mocks its own dependencies with `vi.hoisted` and `vi.mock`:

- `@/lib/supabase/server`: `createSupabaseServerClient` resolves to a hand-built object, at least `auth.getUser()` and whatever `from(...)` chain the route uses;
- the domain function the route calls (for example `@/lib/api/move-item`);
- `@/lib/monitoring/sentry`, so `startRouteSpan` just runs its callback.

A shared set of route mocks (`lib/testing/route-mocks.ts`) is being introduced by the refactor to replace these per-file copies.

**`*.neo4j.test.ts`** (14 files) are ordinary unit tests of the neo4j-mode branch. They set `vi.stubEnv("DATA_BACKEND", "neo4j")` and mock `@/lib/data/<domain>/neo4j` and `@/lib/graph/ensure-user`; they need no database.

**`vitest.setup.ts`** runs before every test file in both configs. It mocks `@/lib/judge/sandbox` so that when a test's fake Supabase client has no `from("users").select(...).eq(...).maybeSingle()` chain, the user counts as an ordinary, non-sandbox account. Without it every route behind `requireMutableUser()` would need a sandbox row in its mock.

**Shared fakes:**

| Fake | Use |
|---|---|
| `lib/stats/testing/fake-supabase.ts` | In-memory Supabase query builder (`select`, `eq`, `in`, `is`, `order`, `range`, `single`) with a row cap like PostgREST's. No RLS: put other users' rows in and check the code filters them out |
| `lib/stats/testing/collection-fixture.ts` | Collection fixtures for the stats tests |
| `lib/sharing/testing/privacy-fixtures.ts` | Sharing privacy fixtures |
| `lib/graph/testing/world.ts` | `createParityWorld()` for graph tests (below) |

**Write-freeze guard.** `lib/judge/writes-frozen.test.ts` reads every `app/api/**/route.ts`, finds those exporting `POST`, `PUT`, `PATCH` or `DELETE`, and fails unless each uses a freeze guard (`requireMutableUser`, `writesFrozen`, `handleSocialMutation`, `handleSocialMarkRead`) or is listed in its `EXEMPT` table with a reason. A new write route that does neither fails the suite. See [architecture.md](./architecture.md#write-freeze).

## Graph integration tests

These compare the Neo4j implementation with the Supabase one against real databases. They run on a throwaway stack from `bench/docker-compose.yml`:

| Service | Image | Local port |
|---|---|---|
| Postgres | `postgres:17` | `127.0.0.1:15432` |
| PostgREST | `postgrest/postgrest:v13.0.7` | `127.0.0.1:15433` |
| Neo4j | `neo4j:2026.10.2` | `17474` (browser), `17687` (Bolt) |

```bash
npm run bench:up        # start the stack and wait for it
npm run bench:schema    # supabase/schema.sql, migrations, indexes.sql into the local Postgres
npm run graph:schema    # Neo4j constraints and indexes
npm run test:graph      # or: npm run test:graph -- lib/data/tags
npm run bench:down      # stop it
```

Credentials are fixed local values in `lib/graph/testing/env.ts`; the tests never read `.env.local` and never reach a hosted project or Aura. `lib/graph/testing/setup.ts` points the driver at the stack and applies the graph schema before each file.

`createParityWorld()` in `lib/graph/testing/world.ts` creates fresh users in both stores, a supabase-js client per user (RLS applies) and one as `service_role`, and `syncGraph()` to copy them into Neo4j with the production importer. How to write read, write and RPC parity tests is in [neo4j-graph-model.md](./neo4j-graph-model.md#testing).

CI's `graph` job runs the same steps on its own runner, with a wait for PostgREST between the schema steps.

## End-to-end tests

Playwright runs `e2e/*.spec.ts` against an app that is already running. It does not start one.

| Variable | Default | Needed for |
|---|---|---|
| `PLAYWRIGHT_BASE_URL` | `http://localhost:3000` | All specs |
| `E2E_AUTH_EMAIL`, `E2E_AUTH_PASSWORD` | none | Signed-in tests; skipped without them |
| `W6_PUBLIC_OWNER_ID` | a fixed id in the spec | `e2e/w6-public-profile.spec.ts`: a user with a seeded public profile in the target database |

Set these in the shell, not in `.env.local`; Playwright does not load it.

- `e2e/smoke.spec.ts`: landing, login, signed-out redirects for `/dashboard` and `/social`, `/judge`, and env-gated sign-in and collection creation.
- `e2e/w6-public-profile.spec.ts`: guest and signed-in views of a public profile.

Playwright is not in CI yet; see [refactor-backlog.md](./refactor-backlog.md).

## SQL tests

`supabase/tests/` holds SQL and Node tests for the database functions, policies and invariants. `npm run test:db:native` runs `supabase/tests/run-native.ps1`, which creates a throwaway PostgreSQL cluster with `initdb`, applies `supabase/schema.sql` and the migrations, runs the SQL files it lists and `concurrency.mjs`, then stops the cluster and leaves its files in the temp folder. It never connects to a configured Supabase project. It is Windows-only today (PowerShell and `.exe` paths) and is not in CI.

`run-native.ps1` also defines the migration order that `npm run bench:schema` reads, so keep its file list current when adding a migration.
