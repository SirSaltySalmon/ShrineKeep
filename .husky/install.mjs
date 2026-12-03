// Installs the git hooks on `npm install`. Skipped in CI, on Vercel, in
// production installs (husky is a dev dependency) and outside a git checkout.
if (process.env.CI || process.env.VERCEL || process.env.NODE_ENV === "production" || process.env.HUSKY === "0") {
  process.exit(0)
}

try {
  const husky = (await import("husky")).default
  const message = husky()
  if (message) console.log(message)
} catch {
  // husky is not installed (production or partial install): nothing to set up.
}
