# ShrineKeep — TODOs

## TODO: Stripe Webhook Failure Recovery

**What:** Build a reconciliation mechanism for the "paid but not Pro" failure state.

**Why:** When `checkout.session.completed` fires and the Supabase upsert fails (rare), the user has paid but doesn't get Pro access. Stripe retries 3x but if all fail, no automatic recovery exists. Currently handled by: log the error, monitor Stripe dashboard for 500s, run manual SQL update.

**Pros:** Eliminates permanent broken state for paying users. Builds trust.

**Cons:** Background job complexity, requires Stripe API integration beyond webhooks.

**Context:** At launch scale (handful of users), manual recovery is fine. Revisit when paid user count makes manual monitoring impractical. Starting point: `app/api/stripe/reconcile/route.ts` that queries Stripe subscriptions API and syncs status to `public.subscriptions` table.

**Depends on:** Phase 1 Stripe integration shipped and monitored for at least 30 days.

---

## Judge sandbox

### Gate or unpublish /judge after the hackathon

**What:** Put `/judge` behind a staff-issued token or unpublish the route so production is not a permanent Turnstile-only account factory.

**Why:** v1 is unlisted + Turnstile. That is enough for a weekend of judges. Captcha farms can still mint Auth users and hit GoTrue rate limits.

**Context:** Enter is same-origin and does not send a secret from the browser. After the event, either require a short-lived token the page POSTs, or remove the route from production. Start at `app/judge/page.tsx` and `POST /api/judge/enter`.

**Effort:** S
**Priority:** P2
**Depends on:** Judge sandbox PR shipped.

---
