import { fileURLToPath } from "node:url"
import { defineConfig } from "vitest/config"

/**
 * Integration tests against the local experiment stack (Postgres + PostgREST +
 * Neo4j in Docker). Separate from `vitest.config.ts` so `npm run test` and CI
 * stay free of Docker.
 *
 *   npm run bench:up && npm run bench:schema   once
 *   npm run test:graph [-- path/to/file]
 */
export default defineConfig({
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./", import.meta.url)),
    },
  },
  test: {
    environment: "node",
    setupFiles: ["./vitest.setup.ts", "./lib/graph/testing/setup.ts"],
    include: ["lib/**/*.graph.test.ts", "app/**/*.graph.test.ts", "bench/**/*.graph.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
})
