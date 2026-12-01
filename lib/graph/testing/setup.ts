import { afterAll, beforeAll } from "vitest"
import { closeGraphDriver, getGraphDatabase, getGraphDriver } from "../driver"
import { applyGraphSchema } from "../schema"
import { pointGraphAtLocalStack } from "./env"
import { closeLocalPg } from "./world"

/**
 * Setup for `*.graph.test.ts` (run with `npm run test:graph`). These tests need
 * the local stack from `bench/docker-compose.yml`; they never touch the hosted
 * Supabase project or Aura.
 */
pointGraphAtLocalStack()

beforeAll(async () => {
  // Test files start in parallel. When the schema gained an index, several of them create it at
  // once and all but one fail; by the retry it exists and every statement is a no-op.
  for (let attempt = 0; ; attempt++) {
    try {
      await applyGraphSchema(getGraphDriver(), getGraphDatabase())
      return
    } catch (error) {
      if (attempt >= 4) throw error
      await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)))
    }
  }
})

afterAll(async () => {
  await closeGraphDriver()
  await closeLocalPg()
})
