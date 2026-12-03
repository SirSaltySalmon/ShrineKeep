/**
 * Benchmark runner for the Neo4j experiment.
 *
 *   npm run bench -- --scale s                       every scenario, one scale
 *   npm run bench -- --scale all                     every scenario, all scales
 *   npm run bench -- --scale m --scenario tree       scenarios whose name contains "tree"
 *   npm run bench -- --scale s --iterations 50
 *
 * Needs the local stack (`npm run bench:up`, `npm run bench:schema`) and data
 * for the scale (`npm run bench:seed -- --scale s`). For each scenario it
 * first checks that all contenders return the same answer, then times them in
 * interleaved order so drift in the machine's load hits them equally.
 */
import { deepStrictEqual } from "node:assert"
import { mkdirSync, readdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import pg from "pg"
import { closeGraphDriver } from "../lib/graph/driver"
import { LOCAL_STACK, pointGraphAtLocalStack } from "../lib/graph/testing/env"
import { createLocalSupabase } from "../lib/graph/testing/local-supabase"
import { readRows, writeRows } from "../lib/graph/tx"
import type { BenchContext, ContenderName, Scenario } from "./lib/scenario"
import { focusUserId, friendUserIds, SCALE_NAMES, strangerUserIds, type ScaleName } from "./seed/generate"

pointGraphAtLocalStack()

const here = dirname(fileURLToPath(import.meta.url))
const CONTENDERS: ContenderName[] = ["app", "sql", "cypher"]

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 ? process.argv[index + 1] : undefined
}

interface Timing {
  min: number
  p50: number
  p95: number
  mean: number
  max: number
  samples: number
}

function summarize(samples: number[]): Timing {
  const sorted = samples.slice().sort((a, b) => a - b)
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]
  const round = (value: number) => Math.round(value * 100) / 100
  return {
    min: round(sorted[0]),
    p50: round(at(0.5)),
    p95: round(at(0.95)),
    mean: round(sorted.reduce((sum, value) => sum + value, 0) / sorted.length),
    max: round(sorted[sorted.length - 1]),
    samples: sorted.length,
  }
}

interface ScenarioResult {
  scenario: string
  title: string
  notes?: string
  scale: ScaleName
  status: "ok" | "mismatch" | "error"
  detail?: string
  /** Contenders that threw, with the reason. The others are still timed. */
  failures: Partial<Record<ContenderName, string>>
  timings: Partial<Record<ContenderName, Timing>>
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === "object" && error !== null && "message" in error)
    return String((error as { message: unknown }).message)
  return typeof error === "string" ? error : JSON.stringify(error)
}

async function loadScenarios(filter: string | undefined): Promise<Scenario[]> {
  const directory = join(here, "scenarios")
  const files = readdirSync(directory)
    .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts") && !file.endsWith(".d.ts"))
    .sort()
  const scenarios: Scenario[] = []
  for (const file of files) {
    const loaded = await import(pathToFileURL(join(directory, file)).href)
    const exported = loaded.default?.default ?? loaded.default
    const list: Scenario[] = Array.isArray(exported) ? exported : [exported]
    for (const scenario of list) {
      if (!scenario || typeof scenario.name !== "string")
        throw new Error(`${file} must default-export a scenario or an array of scenarios`)
      if (!filter || scenario.name.includes(filter)) scenarios.push(scenario)
    }
  }
  return scenarios
}

async function runScenario(
  scenario: Scenario,
  ctx: BenchContext,
  iterationsOverride: number | undefined
): Promise<ScenarioResult> {
  const result: ScenarioResult = {
    scenario: scenario.name,
    title: scenario.title,
    notes: scenario.notes,
    scale: ctx.scale,
    status: "ok",
    failures: {},
    timings: {},
  }
  let names = CONTENDERS.filter((name) => scenario.contenders[name])
  let params: unknown
  let prepared = false
  try {
    params = await scenario.setup(ctx)
    prepared = true
    const call = async (name: ContenderName) => {
      // Reset even when the contender throws: a write that failed halfway must not leave the next contender a changed store.
      try {
        return await scenario.contenders[name]!(ctx, params)
      } finally {
        if (scenario.reset) await scenario.reset(ctx, params)
      }
    }
    // Same answer first: a fast wrong answer is not a result.
    const answers: Partial<Record<ContenderName, unknown>> = {}
    for (const name of names) {
      try {
        answers[name] = JSON.parse(JSON.stringify(scenario.normalize(await call(name)) ?? null))
      } catch (error) {
        // A contender that cannot answer at this scale is a finding, not a reason to skip the others.
        result.failures[name] = describeError(error).slice(0, 300)
      }
    }
    names = names.filter((name) => !result.failures[name])
    if (names.length === 0) {
      result.status = "error"
      result.detail = "every contender failed"
      return result
    }
    for (const name of names.slice(1)) {
      try {
        deepStrictEqual(answers[name], answers[names[0]])
      } catch (error) {
        result.status = "mismatch"
        result.detail = `${name} disagrees with ${names[0]}: ${(error as Error).message.split("\n").slice(0, 12).join(" | ")}`
        return result
      }
    }
    const iterations = iterationsOverride ?? scenario.iterations ?? (ctx.scale === "l" ? 10 : 30)
    const warmup = Math.max(2, Math.floor(iterations / 5))
    for (let round = 0; round < warmup; round++) for (const name of names) await call(name)
    const samples: Partial<Record<ContenderName, number[]>> = {}
    for (const name of names) samples[name] = []
    for (let round = 0; round < iterations; round++) {
      for (let offset = 0; offset < names.length; offset++) {
        const name = names[(round + offset) % names.length]
        const started = performance.now()
        try {
          await scenario.contenders[name]!(ctx, params)
          samples[name]!.push(performance.now() - started)
        } finally {
          if (scenario.reset) await scenario.reset(ctx, params)
        }
      }
    }
    for (const name of names) result.timings[name] = summarize(samples[name]!)
  } catch (error) {
    result.status = "error"
    result.detail = describeError(error)
  } finally {
    if (prepared && scenario.teardown) {
      try {
        await scenario.teardown(ctx, params)
      } catch (error) {
        console.error(`teardown of ${scenario.name} failed: ${describeError(error)}`)
      }
    }
  }
  return result
}

function markdown(results: ScenarioResult[]): string {
  const lines = [
    "| Scenario | Scale | App today p50 / p95 (ms) | Best SQL p50 / p95 | Cypher p50 / p95 | Fastest |",
    "|---|---|---|---|---|---|",
  ]
  const cellFor = (result: ScenarioResult, name: ContenderName) => {
    const timing = result.timings[name]
    if (timing) return `${timing.p50} / ${timing.p95}`
    return result.failures[name] ? `FAILS: ${result.failures[name]!.replace(/\|/g, "/").slice(0, 80)}` : "n/a"
  }
  for (const result of results) {
    if (result.status !== "ok") {
      lines.push(
        `| ${result.scenario} | ${result.scale} | ${result.status.toUpperCase()}: ${(result.detail ?? "").replace(/\|/g, "/").slice(0, 160)} | | | |`
      )
      continue
    }
    const ranked = CONTENDERS.filter((name) => result.timings[name]).sort(
      (a, b) => result.timings[a]!.p50 - result.timings[b]!.p50
    )
    lines.push(
      `| ${result.scenario} | ${result.scale} | ${cellFor(result, "app")} | ${cellFor(result, "sql")} | ${cellFor(result, "cypher")} | ${ranked[0]} |`
    )
  }
  return lines.join("\n")
}

async function main() {
  const requested = argument("scale") ?? "s"
  const scales = requested === "all" ? SCALE_NAMES : [requested as ScaleName]
  const iterations = argument("iterations") ? Number(argument("iterations")) : undefined
  if (iterations !== undefined && (!Number.isInteger(iterations) || iterations < 1)) {
    throw new Error("--iterations must be a positive whole number")
  }
  const scenarios = await loadScenarios(argument("scenario"))
  if (scenarios.length === 0) throw new Error("No scenario matched")
  const pool = new pg.Pool({ connectionString: LOCAL_STACK.pgUrl, max: 8 })
  const results: ScenarioResult[] = []
  try {
    for (const scale of scales) {
      const focus = focusUserId(scale)
      const seeded = await pool.query("SELECT count(*)::int AS n FROM public.boxes WHERE user_id = $1", [focus])
      if (seeded.rows[0].n === 0)
        throw new Error(`No data for scale "${scale}". Run: npm run bench:seed -- --scale ${scale}`)
      const ctx: BenchContext = {
        scale,
        focusUserId: focus,
        friendUserIds: friendUserIds(scale),
        strangerUserIds: strangerUserIds(scale),
        supabase: createLocalSupabase("authenticated", focus),
        service: createLocalSupabase("service_role"),
        pg: pool,
        sql: async (text, params = []) => (await pool.query(text, params)).rows,
        cypher: (text, params = {}) => readRows(text, params),
        cypherWrite: (text, params = {}) => writeRows(text, params),
      }
      for (const scenario of scenarios) {
        const result = await runScenario(scenario, ctx, iterations)
        results.push(result)
        const failed = CONTENDERS.filter((name) => result.failures[name]).map(
          (name) => `${name} FAILS (${result.failures[name]})`
        )
        const summary =
          result.status === "ok"
            ? CONTENDERS.filter((name) => result.timings[name])
                .map((name) => `${name} ${result.timings[name]!.p50}ms`)
                .concat(failed)
                .join(", ")
            : `${result.status}: ${result.detail}`
        console.log(`[${scale}] ${scenario.name}: ${summary}`)
      }
    }
  } finally {
    await pool.end()
    await closeGraphDriver()
  }
  const outDir = join(here, "results")
  mkdirSync(outDir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, "-")
  const payload = { generatedAt: new Date().toISOString(), scales, node: process.version, results }
  writeFileSync(join(outDir, `${stamp}.json`), JSON.stringify(payload, null, 2))
  writeFileSync(join(outDir, `latest-${requested}.json`), JSON.stringify(payload, null, 2))
  console.log("\n" + markdown(results) + "\n")
  if (results.some((result) => result.status !== "ok")) process.exitCode = 1
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
