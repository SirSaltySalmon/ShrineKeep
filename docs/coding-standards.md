# ShrineKeep coding standards

The rules new code follows. Each rule says what enforces it; a rule with no tool behind it is enforced in review. The reasons and the patterns to avoid are in [code-smells.md](./code-smells.md). Visual rules live in [DESIGN.md](./DESIGN.md) and are not repeated here.

Read this before writing code. If a rule blocks something reasonable, change the rule in the same PR and say why.

## 1. Tooling

| Tool | Command | What it covers |
|---|---|---|
| Prettier | `npm run format`, `npm run format:check` | Layout: no semicolons, double quotes, 2 spaces, es5 trailing commas, 120 columns, sorted Tailwind classes |
| ESLint | `npm run lint` | Correctness and conventions; warnings are capped and may not grow |
| TypeScript | `npm run typecheck` | `strict`, `noImplicitOverride`, `noFallthroughCasesInSwitch` |
| Vitest | `npm run test`, `npm run test:graph` | Unit and route tests; graph tests need the Docker stack and run in CI |
| Playwright | `npm run test:e2e` | Smoke tests against a running app |
| All of the above except e2e and graph | `npm run check` | The gate to run before pushing |

A pre-commit hook formats and lint-fixes staged files. Never argue about layout in review; change the Prettier config instead.

## 2. Layers

```
app/**/page.tsx, *-client.tsx, components/**      UI
        │  calls
lib/hooks/**, lib/data/*/client.ts, lib/http/client.ts   client data access
        │  HTTP
app/api/**/route.ts                                route: auth, parse, call, map
        │  calls
lib/api/**, lib/<feature>/server/**                domain: rules and invariants
        │  calls
lib/data/<domain>/index.ts                         data: one dispatcher per domain
        │  calls
lib/data/<domain>/{neo4j,supabase}.ts, lib/graph/**, lib/supabase/**   stores
```

- Imports point down this list only. `lib/` never imports from `app/` or `components/`. `lib/data` never imports from `lib/api`.
- Only `app/api/**` and `lib/http/**` may import `next/server`. Domain and data code returns values and throws typed errors; it does not build responses.
- Nothing outside `lib/data/<domain>/` imports that domain's `neo4j.ts` or `supabase.ts`. Callers use the domain's `index.ts`, which is the only place that reads `getDataBackend()`.
- UI code never calls `supabase.from(...)` and never branches on the data backend. It goes through `lib/data/*/client.ts` or a query hook.
- Shared primitives have one home: ids in `lib/ids.ts`, env in `lib/env.ts`, HTTP helpers in `lib/http/`, domain types in `lib/types.ts`.

## 3. Route handlers

A route does four things: authenticate, parse, call one domain function, return. Target size is under 40 lines.

- Authenticate with a wrapper from `lib/http/route.ts` (`withMutableUser`, `withSessionUser`, `withModerator`, `withCron`). Do not call `supabase.auth.getUser()` or compare secrets in a route.
- Every handler that writes domain data must be covered by the write freeze. `lib/judge/writes-frozen.test.ts` fails otherwise.
- Parse the body with `parseBody(request, schema)` and a zod schema. `(await request.json()) as T` is not allowed.
- Throw `HttpError` (or a typed domain error) and let the wrapper map it. Do not choose a status by comparing `error.message`.
- Unexpected errors are reported to Sentry by the wrapper and answered with the route's fixed fallback message. Never return a raw `error.message` in a 500.
- Error bodies are `{ error: string, code?: string }`. Success bodies return the data; do not add a `success: true` flag to new routes.
- No `console.*` in routes. Use the Sentry helpers in `lib/monitoring/sentry.ts`.

## 4. Domain and data code

- A domain function takes plain arguments (ids, parsed input, the user id) and returns plain data.
- Errors are classes with a stable `code`. Callers use `instanceof` or `code`.
- Limits and caps are named constants defined once (`MAX_PRICE`, `MAX_TAGS_PER_USER`) and imported everywhere else.
- Read env through `lib/env.ts`. `process.env.X` and `process.env.X!` do not appear elsewhere. Feature flags are functions in that module.
- Cypher follows the query rules in [neo4j-graph-model.md](./neo4j-graph-model.md).
- Test helpers live in a `testing/` folder or a `*.test.ts` file, never beside production modules under a production-looking name.

## 5. Client code

- Server state goes through TanStack Query. Keys come from a factory (`lib/dashboard/query-keys.ts`, `lib/social/query-keys.ts`, `lib/sharing/cache-keys.ts`); do not hand-build key arrays.
- Requests go through `requestJson` in `lib/http/client.ts`, which throws `ApiError`. No bare `fetch(` in components, and no `res.json().catch(() => ({}))`.
- User feedback uses the toast and `ConfirmDialog` primitives in `components/ui/`. `alert()` and `window.confirm()` are not used.
- `useEffect` is for synchronising with something outside React. It is not for deriving state from props or state (compute it during render, or reset with a `key`), and not for fetching where a query fits.
- Do not disable `react-hooks/exhaustive-deps`. Restructure the code instead.
- List keys are stable ids, never the array index when items can be added, removed or reordered.
- A value needed three or more levels down goes in a context or a hook, not through props.
- `"use client"` only where the file uses state, effects, handlers or browser APIs.

## 6. Size and shape

These are targets that trigger a second look, not hard limits.

| Thing | Target |
|---|---|
| Component or hook file | under 300 lines |
| Function | under 80 lines |
| Component props | under 10 |
| `useState` calls in one component | under 8; beyond that use a reducer or split |
| Function parameters | under 5; beyond that pass an object |

One component per file, except small private helpers used only by that component.

## 7. Types

- No `any`. No `as unknown as`. A cast needs a comment saying why the compiler cannot know.
- Data crossing a boundary (request body, response JSON, graph record, `localStorage`) is parsed, not cast.
- Use `import type` for type-only imports.
- Shared domain shapes are declared once in `lib/types.ts`; feature-specific view models live with the feature.

## 8. Naming and files

- Files are kebab-case. Components are PascalCase, hooks are `useX`, constants are `SCREAMING_SNAKE_CASE`.
- New components use named exports. Next.js files that require a default export (`page.tsx`, `layout.tsx`, `route.ts` handlers excepted) keep one.
- Import with the `@/` alias across folders and `./` for siblings. No `../../`.
- Feature components live in a feature folder (`components/settings/`, `components/social/`). Only truly shared components sit at the top of `components/`. `components/ui/` holds primitives only.
- Tests sit next to the file they test: `x.ts` and `x.test.ts` (or `.test.tsx` for component tests).

## 9. Tests

- Test behaviour: what a function returns, what a route answers, what a component renders and does. Do not read a source file and assert on its text.
- Component tests use React Testing Library in the jsdom environment (`*.test.tsx`).
- Route tests use the shared mocks in `lib/testing/route-mocks.ts`. Do not re-create the Supabase mock in each file.
- Cover the success path and the main failure path of every route and domain function.
- A refactor PR does not delete a test without replacing it with one at least as strong.

## 10. Design system

- Themed routes paint with tokens only (`bg-background`, `text-muted-foreground`, `hsl(var(--value-color))`). No hex, no `rgb()`, no Tailwind palette classes such as `text-green-600`.
- Surfaces use `components/ui` primitives or the `sk-outline*` / `sk-raised*` classes.
- Adding a colour or a component follows the procedure in DESIGN.md and is recorded in its decisions log.

## 11. Pull requests

- One purpose per PR. A refactor PR changes structure and keeps behaviour; say so in the description and list any intended behaviour change.
- `npm run check` passes locally. CI must be green, including the graph job.
- Update `docs/architecture.md` when a boundary or flow changes, and this file when a rule changes.
