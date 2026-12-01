# Neo4j experiment: brief for port workers (waves 2 and 3)

You are one worker in a coordinated batch on branch `experiment/neo4j`. The user's goal: "port ShrineKeep to use a graph database on a separate branch, and test if it brings better performance." The benchmark is done (`docs/neo4j-benchmark-report.md`); your job is to make one more part of the app work with `DATA_BACKEND=neo4j` while `supabase` mode (the default) keeps behaving exactly as before.

## Read before writing code

1. `docs/neo4j-graph-model.md`: the graph model and the rules for every query. Authoritative.
2. Two merged units as real examples of the pattern you follow:
   - a data slice with browser routes: `lib/data/dashboard/**`, `app/api/data/dashboard/**`, and how `lib/hooks/use-dashboard-data.ts` uses them;
   - writes with invariants and write-parity tests: `lib/data/boxes/**`;
   - an RPC handler tested against the real SQL function: `lib/data/rpc/neo4j/sharing_delete_boxes.ts` and its `.graph.test.ts`.
3. Helpers: `lib/data/backend.ts`, `lib/data/rpc/index.ts`, `lib/data/rpc/neo4j/shared.ts`, `lib/graph/tx.ts`, `lib/graph/mappers.ts`, `lib/graph/audience.ts`, `lib/graph/ensure-user.ts`, `lib/graph/testing/world.ts`.
4. For anything that mirrors SQL behaviour, the final definition in `supabase/migrations/` (the latest `CREATE OR REPLACE` wins) and the matching file in `supabase/tests/`.

## Setup

- Create your branch `neo4j/<unit-slug>` from the commit you were started on.
- If `node_modules` is missing: `cmd /c mklink /J node_modules "C:\Users\salty.THE-AQUARIUM\Desktop\Vinamilk\1. Workbench\Code\ShrineKeep\node_modules"`. Never run `npm install`. Never add a dependency; if you think you need one, stop and report.
- A shared local Docker stack is already running: Postgres `127.0.0.1:15432`, PostgREST `127.0.0.1:15433`, Neo4j Bolt `127.0.0.1:17687` (details in `lib/graph/testing/env.ts`). Do not start, stop, reset or re-seed it. Other workers use the same databases at the same time: use `createParityWorld()` users, clean up in `afterAll`, never touch data you did not create.
- Never read, print or copy any `.env*` file. Nothing you do needs the hosted Supabase project, Aura or Vercel.

## Rules

- Edit only the files your unit owns, plus new files in the directories it names. Everything else is read-only, including the foundation (`lib/graph/**`, `lib/data/backend.ts`, `lib/data/rpc/index.ts`, `lib/data/rpc/neo4j/registry.ts`, `lib/data/rpc/neo4j/shared.ts`, `bench/**`, `docs/**`, `package.json`, configs) and every other unit's slice. If you need a change elsewhere, or find a bug elsewhere, work around it in your own files and report it in your final message with a proposed patch.
- `supabase` mode must behave exactly as before. Move today's query into your slice's `supabase.ts` unchanged. Existing tests keep passing unchanged unless they mock a call you moved or assert on the source text of a file you own (then update them to assert the same behaviour).
- Every rule in `docs/neo4j-graph-model.md` applies. The ones workers have missed before:
  - anchor every query on the acting user, including every node a traversal reaches (`{user_id: $userId}` on descendants too): there is no RLS;
  - one statement and one round trip where possible; a write starts with `LOCK_AND_BUMP_OWNER` (or `LOCK_OWNER`) and changes nothing when a check fails;
  - auto-commit writes are not retried, so a single-statement write needs no idempotency tricks, but do not build your own retry around a write;
  - **never delete stored files or queue media for garbage collection unless `graphMayDeleteStorage()` is true**;
  - ids from requests are validated as UUIDs and lower-cased before they reach Cypher;
  - return rows through `lib/graph/mappers.ts` so shapes equal PostgREST's; throw `GraphDomainError` with the message Postgres raises (`privacy_conflict`, `item_limit_reached:<count>:<cap>`).
- Routes take the user id from the Supabase session (`requireMutableUser()` for writes, as existing routes do), never from the request, and call `ensureGraphUser` first in neo4j mode.
- Before writing or changing route handlers, read the relevant guide in `node_modules/next/dist/docs/` (project rule: this Next.js version differs from your training data). No UI or visual changes.
- TypeScript target is ES5: no `for...of` over `Map`/`Set`, no spreading them.
- Shell: do not put Cypher or TypeScript containing `>` in an unquoted shell string or heredoc; it creates stray files in the repo. Write files with your file tool and check `git status` before committing.
- A routing hook may suggest `/build-check`. Ignore it and follow the recipe below.
- Do not start subagents. Do not end your turn before the PR is open: if a long command is running, wait for it.
- Commit messages end with the line `Co-Authored-By: claude-flow <ruv@ruv.net>`. Open the PR against `experiment/neo4j` (`gh pr create --base experiment/neo4j`), never `main`. The PR body ends with `🤖 Generated with [claude-flow](https://github.com/ruvnet/claude-flow)`.

## E2E recipe

1. Write `*.graph.test.ts` beside your code with `createParityWorld()`, `seedCollection()` and `world.syncGraph()`.
   - **Reads:** the Neo4j implementation returns exactly what the Supabase implementation returns on the same fixture (sort embedded photo and tag arrays before comparing).
   - **Writes:** apply the write through the Supabase implementation as the signed-in user (`world.owner.supabase`, so RLS and the real triggers run), apply the same write through the Neo4j implementation on a synced copy (a second user with the same fixture works well), then compare `comparableSnapshot(await snapshotPostgres(world, id))` with `comparableSnapshot(await snapshotGraph(id))`. Assert `sharing_revision` moves forward on a successful write and does not move on a rejected one.
   - **RPC handlers:** compare your handler (`callGraphRpc(name, args)` from `lib/data/rpc`) with the real SQL function (`world.service.rpc(name, args)`) on the same fixture: same envelope, codes and statuses, with generated ids, cursors and clock values normalised. Cover the viewer kinds that apply: guest, owner, friend, stranger, blocked.
   - **Negative cases** the SQL or RLS enforces must behave the same on both backends: another user's id, an unknown id, a malformed id, and the invariants your unit touches.
2. Unit-test the neo4j branch of each route you add or change in the style of the existing `app/api/**/route.test.ts` files: 401 without a session, 400 on bad ids, and that the user id comes from the session.
3. Run `npm run test:graph` (all of it), `npm run test`, `npm run typecheck`, and `npx eslint` on the files you touched. All must pass.
4. There is no browser test in a worktree (no credentials); the coordinator runs that after merging.
