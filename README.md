# ShrineKeep
## "Consumerism has never been this organized."

Collection manager web app for tracking items, value, spending, and wishlist progress.

- Live site: [shrinekeep.com](https://www.shrinekeep.com)

## What ShrineKeep does

- Organizes collections in nested boxes (folder-style hierarchy).
- Tracks item metadata: value, acquisition date/price, photos, tags.
- Supports wishlist-to-acquired workflow.
- Visualizes value history over time.
- Includes filtered search, sharing, theming, and drag-and-drop movement.

## Core user flow

1. Public user lands on `/landing`.
2. Authenticated users are routed to `/dashboard`.
3. `/dashboard` is the primary workspace:
   - browse boxes and items,
   - run search and filters,
   - create/edit/delete/move content.
4. `/wishlist` manages public/private wishlist and sharing.
5. `/settings` controls profile, theme, and billing/subscription settings.

## Architecture overview

### Frontend

- Next.js App Router (TypeScript, React).
- UI: Tailwind + shadcn/ui + Radix.
- Interaction-heavy dashboard UX with drag/drop and selection mode.

### Backend and data

- Supabase:
  - Auth,
  - Postgres (RLS-enabled),
  - Storage (`item-photos`, `avatars` buckets).
- Neo4j (optional): with `DATA_BACKEND=neo4j`, domain data (boxes, items, tags, value history, social, sharing) is served from a Neo4j graph instead of Postgres. Auth, storage and billing stay on Supabase. See `docs/architecture.md` and `docs/neo4j-cutover.md`.
- Next.js route handlers under `app/api/*` for server actions and integrations.

### Integrations

- Stripe for subscriptions.
- Resend for email and moderation notifications.
- Cloudflare Turnstile for anti-abuse.
- Sentry for monitoring.
- SerpAPI for image search.

### Main code areas

- `app/` routes, pages, and API handlers.
- `components/` UI and feature components.
- `lib/api/`, `lib/services/` reusable domain/business logic for item/box operations.
- `lib/data/` one implementation per data backend for each domain; `lib/graph/` the Neo4j driver and importer.
- `lib/supabase/` server/client/service Supabase setup.
- `docs/` project-level documentation (index below).

### Documentation

- [`docs/architecture.md`](docs/architecture.md) - layers, data backends, request flows
- [`docs/coding-standards.md`](docs/coding-standards.md) - rules new code follows
- [`docs/code-smells.md`](docs/code-smells.md) - patterns to avoid and why
- [`docs/refactor-backlog.md`](docs/refactor-backlog.md) - the maintainability refactor and what it defers
- [`docs/testing.md`](docs/testing.md) - test suites and how to run them
- [`docs/DESIGN.md`](docs/DESIGN.md) - design system (token-based, user themes)
- [`docs/neo4j-graph-model.md`](docs/neo4j-graph-model.md) - graph model and Cypher rules
- [`docs/neo4j-cutover.md`](docs/neo4j-cutover.md) - runbook for switching domain data to Neo4j
- [`docs/moderation.md`](docs/moderation.md) - moderator operations
- [`docs/archive/`](docs/archive/README.md) - finished plans and logs, kept for history

## Tech stack

- Next.js 16 + React 18 + TypeScript
- Supabase, optionally Neo4j
- TanStack Query
- Tailwind CSS + shadcn/ui
- Stripe + Resend + Turnstile
- Recharts, dnd-kit
- Sentry

## Local development

### Prerequisites

- Node.js 22 (`nvm use 22`; CI uses 22)
- npm
- Supabase project

Optional: Stripe, Resend, SerpAPI, Turnstile, Neo4j, Docker (for the graph tests).

### Quick start

```bash
git clone https://github.com/SirSaltySalmon/ShrineKeep
cd ShrineKeep
npm ci
cp .env.local.example .env.local
npm run dev
```

For complete setup (Supabase schema, buckets, OAuth, troubleshooting), see `SETUP.md`.

## Environment variables

Minimum required for local app boot:

- `NEXT_PUBLIC_SUPABASE_URL`
- `NEXT_PUBLIC_SUPABASE_ANON_KEY`
- `SUPABASE_SERVICE_ROLE_KEY`

Optional integrations require additional variables (Stripe, Resend, Turnstile, SerpAPI, Neo4j). Use `.env.local.example` as the source of truth.

## Quality workflow

### Scripts

- `npm run dev` - start local dev server
- `npm run lint` - ESLint checks
- `npm run typecheck` - strict TypeScript check
- `npm run test` - unit tests (Vitest)
- `npm run test:watch` - watch mode for unit tests
- `npm run test:e2e` - Playwright smoke tests
- `npm run test:graph` - graph integration tests (needs the Docker stack, see `docs/testing.md`)
- `npm run check` - the gate to run before pushing (today the unit tests; the refactor is extending it to format check + lint + typecheck + unit tests)
- `npm run check:full` - lint + typecheck + test (full quality pass)

### CI

GitHub Actions workflow at `.github/workflows/ci.yml` runs four jobs on every pull request and on pushes to `main`:

- `typecheck`
- `lint`
- `unit` (`npm run check`)
- `graph` (graph integration tests against a throwaway Postgres + PostgREST + Neo4j stack)

## Testing strategy

- Vitest unit and route tests for `lib/*` and `app/api/*`.
- Graph integration tests that compare the Neo4j and Supabase implementations against real databases.
- Playwright smoke tests for core journeys (run by hand against a running app).

Details and commands: `docs/testing.md`. Rules for new tests: `docs/coding-standards.md`.

## Security model

- RLS is enabled on data tables.
- Server routes verify ownership and session auth before writes.
- Storage paths are user-scoped and validated.
- Moderation routes are gated by trusted moderator identity checks.

See `docs/moderation.md` for moderation operations.

## Deployment

Recommended: Vercel.

1. Push repository to GitHub.
2. Import project in Vercel.
3. Configure environment variables.
4. Deploy.

Run `npm run check` before opening a PR, and `npm run check:full` when touching broad areas or preparing larger releases.

## Contributing

See [`CONTRIBUTING.md`](CONTRIBUTING.md).
