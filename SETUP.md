# ShrineKeep Setup Guide

This guide will walk you through setting up ShrineKeep from scratch.

## Step 1: Install Node 22 and Dependencies

The project builds and runs CI on Node 22. With [nvm](https://github.com/nvm-sh/nvm) (macOS, Linux) or [nvm-windows](https://github.com/coreybutler/nvm-windows):

```bash
nvm install 22
nvm use 22
npm ci
```

## Step 2: Set Up Supabase

1. Go to [supabase.com](https://supabase.com) and create a free account
2. Create a new project
3. Wait for the project to finish provisioning (takes a few minutes)

### Get Your Supabase Credentials

1. Go to **Settings** > **API**
2. Copy the following:
   - **Project URL** (this is your `NEXT_PUBLIC_SUPABASE_URL`)
   - **anon/public key** (this is your `NEXT_PUBLIC_SUPABASE_ANON_KEY`)
3. Go to **Settings** > **Database**
4. Copy the **service_role key** (this is your `SUPABASE_SERVICE_ROLE_KEY` - keep this secret!)

### Set Up Database Schema

1. In Supabase, go to **SQL Editor**
2. Click **New Query**
3. Open the file `supabase/schema.sql` from this project
4. Copy the entire contents and paste into the SQL Editor
5. Click **Run** (Ctrl+Enter, or Cmd+Enter on macOS)
6. You should see "Success. No rows returned"
7. Apply the migrations in `supabase/migrations/`, then `supabase/indexes.sql`. With the [Supabase CLI](https://supabase.com/docs/guides/cli) linked to your project, `supabase db push` applies the migrations. The order the tests use is the file list in `supabase/tests/run-native.ps1`.

### Create Storage Bucket

1. In Supabase, go to **Storage**
2. Click **New bucket**
3. Name it: `item-photos`
4. Make it **Private** (toggle OFF - bucket should be private for security)
5. Click **Create bucket**

**Important**: The bucket must be **private** for the security policies to work correctly. Images are stored in user-specific folders (`{user_id}/items/{filename}`) and access is controlled by Row Level Security policies:
- Private items: Only the owner can access (via signed URLs)
- Wishlist items: Publicly accessible (via public URLs, controlled by storage policies)

### Create Avatars Bucket (for profile photos)

1. In Supabase **Storage**, click **New bucket**
2. Name it: `avatars`
3. Make it **Public** (so profile photos can be shown without signed URLs)
4. Optionally set **File size limit** to 2 MB and **Allowed MIME types** to `image/jpeg`, `image/png`, `image/gif`, `image/webp`
5. Click **Create bucket**
6. The `avatars` storage policies live in `supabase/schema.sql`. Apply that file on a new project before using profile photos.

### Enable Google Sign-In (Optional)

To use “Sign in with Google” you must enable the Google provider in Supabase and add credentials from Google Cloud.

1. In Supabase, go to **Authentication** > **Providers**
2. Find **Google** and turn it **ON**
3. In [Google Cloud Console](https://console.cloud.google.com/), create or select a project
4. Go to **APIs & Services** > **Credentials** > **Create credentials** > **OAuth client ID**
5. Choose **Web application**, set **Authorized redirect URIs** to:
   - `https://<your-project-ref>.supabase.co/auth/v1/callback`  
   (Find your project ref in Supabase **Settings** > **API** > **Project URL**, e.g. `https://abcdefgh.supabase.co` → ref is `abcdefgh`)
6. Copy the **Client ID** and **Client secret** into Supabase under **Authentication** > **Providers** > **Google**
7. Save

For local dev, you can also add `http://localhost:3000` as an authorized origin in the Google OAuth client if needed.

### Configure Redirect URLs (required for Google sign-in)

If you use Google sign-in, you **must** add your app’s callback URL to Supabase. Otherwise Supabase will send users back to your **Site URL** (e.g. the homepage) instead of completing sign-in.

1. In Supabase, go to **Authentication** → **URL Configuration**
2. Set **Site URL** to your app’s root (e.g. `https://shrinekeep.com` or `http://localhost:3000`)
3. Under **Redirect URLs**, add these **exact** URLs (one per line):
   - **Local:** `http://localhost:3000/auth/callback`
   - **Production:** `https://yourdomain.com/auth/callback` (replace with your real domain)
4. Click **Save**

You can also use wildcards (e.g. `http://localhost:3000/*`, `https://shrinekeep.com/*`) so the same list works for password reset links (e.g. `/auth/reset-password`).

### Log in with custom SMTP (Optional)
1. Go to **Authentication**
2. Go to **Email** and check out **SMTP Settings**. Almost required for production grade deployment.
3. Get information from your domain name & email provider and submit.



## Step 3: Configure Environment Variables

1. Copy `.env.local.example` to `.env.local`:
   ```bash
   cp .env.local.example .env.local
   ```

2. Open `.env.local` and fill in your Supabase credentials:
   ```
   NEXT_PUBLIC_SUPABASE_URL=https://your-project.supabase.co
   NEXT_PUBLIC_SUPABASE_ANON_KEY=your-anon-key-here
   SUPABASE_SERVICE_ROLE_KEY=your-service-role-key-here
   ```

## Step 4: Set up Captcha with Cloudflare Turnstile (Optional)

This website implements captcha integration for Cloudflare Turnstile.

1. Follow Supabase's guide [here](https://supabase.com/docs/guides/auth/auth-captcha?queryGroups=captcha-method&captcha-method=turnstile-1) up until you have input your secret key and copied your site key
2. Add to `.env.local`:
   ```
   TURNSTILE_SITEKEY=your-turnstile-sitekey-here
   ```

If you turn off Captcha in Supabase, this step is optional.

## Step 5: Set Up SerpAPI for Image Search (Optional)

This is optional but enables the image search feature (search the web for item thumbnails). The app uses SerpAPI’s **Google Images Light** engine (minimal data, faster responses).

1. Go to [serpapi.com](https://serpapi.com) and create a free account
2. Open your [API key page](https://serpapi.com/manage-api-key)
3. Copy your API key
4. Add to `.env.local` (do **not** use `NEXT_PUBLIC_`—the key stays server-side):
   ```
   SERPAPI_API_KEY=your-serpapi-api-key
   ```

The free tier includes a limited number of searches per month.

## Step 6: Run the Development Server

```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000) in your browser.

## Step 7: Create Your First Account

1. Click **Sign up**
2. Enter a name, email, and password
3. Or sign up with Google (if you configured OAuth in Supabase)

## Step 8: Neo4j Data Backend (Optional)

By default all domain data lives in Supabase Postgres (`DATA_BACKEND=supabase`). To serve boxes, items, tags, value history, social and sharing data from Neo4j instead, set in `.env.local`:

```
DATA_BACKEND=neo4j
NEXT_PUBLIC_DATA_BACKEND=neo4j
NEO4J_URI=neo4j+s://your-instance.databases.neo4j.io
NEO4J_USERNAME=neo4j
NEO4J_PASSWORD=your-neo4j-password
```

Set both backend variables to the same value. `NEXT_PUBLIC_DATA_BACKEND` is baked in at build time, so restart `npm run dev` (or rebuild) after changing it. Auth, storage and billing stay on Supabase in either mode. The graph starts empty: filling it from Postgres, and the order of steps for a real switch, are in `docs/neo4j-cutover.md`. How the modes differ is in `docs/architecture.md`.

### Local stack for graph tests

The graph integration tests run against Docker, not against your Supabase project or Neo4j instance. With Docker running:

```bash
npm run bench:up        # Postgres 17, PostgREST, Neo4j (bench/docker-compose.yml)
npm run bench:schema    # schema + migrations into the local Postgres
npm run graph:schema    # Neo4j constraints and indexes
npm run test:graph
npm run bench:down
```

See `docs/testing.md` for ports and details.

## Step 9: Quality Checks

```bash
npm run check        # the gate to run before pushing
npm run lint
npm run typecheck
npm run test         # unit and route tests
npm run test:e2e     # Playwright, against a running app
```

The refactor is adding `npm run format` and `npm run format:check` (Prettier) and extending `npm run check` to run format check, lint, typecheck and unit tests (see `docs/refactor-backlog.md`). The SQL tests (`npm run test:db:native`) are Windows-only today; see `docs/testing.md`.

## Step 10: Cloud Deployment (Optional)

If you want to access your site from the internet, you can use cloud deployment services. One such is below.

1. Push your code to GitHub
2. Import your repository in [Vercel](https://vercel.com)
3. Add your **environment variables** in Vercel's project settings. This is **IMPORTANT**, because .env.local has been set to be ignored by git and will not be pushed to GitHub for security purposes. Without configuring, the website will be missing vital API keys.
4. Deploy!

## Troubleshooting

### "Invalid API key" error
- Make sure your `.env.local` file has the correct values
- Restart the dev server after changing environment variables

### "Storage bucket not found" error
- Make sure you created the `item-photos` bucket in Supabase Storage
- Make sure it's set to **Private** (see Create Storage Bucket above)

### Database errors
- Make sure you ran the `schema.sql` script and the migrations (see Set Up Database Schema)
- Check that all tables were created (go to **Table Editor** in Supabase)

### Error saving wishlist item
- If the database was created before `box_id` was made nullable, run in Supabase SQL Editor:  
  `ALTER TABLE public.items ALTER COLUMN box_id DROP NOT NULL;`

### Image search not working
- Make sure you added `SERPAPI_API_KEY` to `.env.local`
- Restart the dev server after adding the key
- Check your [SerpAPI dashboard](https://serpapi.com/manage-api-key) for quota and errors

### Google sign-in takes me back to the homepage
- Supabase is redirecting to your **Site URL** because the auth callback URL is not allowed. Add it in Supabase: **Authentication** → **URL Configuration** → **Redirect URLs**. Add exactly:
  - `http://localhost:3000/auth/callback` (local)
  - `https://yourdomain.com/auth/callback` (production)
- Save, then try signing in with Google again.

### "Unsupported provider: provider is not enabled" (Google sign-in)
- Google sign-in must be enabled in your Supabase project
- In Supabase go to **Authentication** > **Providers**, turn **Google** **ON**, and add your Google OAuth Client ID and Client secret (see **Enable Google Sign-In** above)

### Settings not saving
- Ensure the `user_settings` table exists in your database
- For **Personal → AI widget and tutorial**, apply `supabase/migrations/20260906192956_add_ai_widget_preferences.sql` before deploying the UI. It adds the account-wide widget visibility preference (visible by default) and a tutorial restart timestamp. Existing completion flags are preserved.

### Public wishlist link not working
- Ensure `user_settings` table exists and has RLS policies enabled
- Make sure the wishlist is set to public in Settings
- Verify the share token is valid

### Header shows Collector-xxxxxxxx instead of Google name
- Nav and public profile both use `public.users.name`. Google/OAuth names are stored there at signup. An empty name falls back to `Collector-<last 8 of user id>` without using email or username. Edit **Settings → Personal → Display name** to change what other people see.

## Next Steps

- Start adding items to your collection!
- Create boxes to organize your items
- Add items to your wishlist
- Track value changes over time

For deployment instructions, see the main README.md file.
