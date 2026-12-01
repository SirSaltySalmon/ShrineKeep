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
  await applyGraphSchema(getGraphDriver(), getGraphDatabase())
})

afterAll(async () => {
  await closeGraphDriver()
  await closeLocalPg()
})
