/**
 * Write docs/neo4j-benchmark-report.md from the benchmark results.
 *
 *   npx tsx bench/report.ts
 *
 * Reads bench/results/latest-s.json, latest-m.json, latest-l.json and
 * latest-all.json (whichever exist; for a scenario at a scale the newest run
 * wins) and bench/results/cloud-latest.json when present.
 *
 * The verdict and notes are written by hand: whatever sits between
 * `<!-- VERDICT:start -->` and `<!-- VERDICT:end -->` (and the NOTES pair) in
 * the existing report is kept when the file is regenerated.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import os from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..")
const resultsDir = join(repoRoot, "bench", "results")
const reportPath = join(repoRoot, "docs", "neo4j-benchmark-report.md")

type ContenderName = "app" | "sql" | "cypher"
const CONTENDERS: ContenderName[] = ["app", "sql", "cypher"]
const SCALE_ORDER = ["s", "m", "l"]

interface Timing {
  min: number
  p50: number
  p95: number
  mean: number
  max: number
  samples: number
}

interface ScenarioResult {
  scenario: string
  title: string
  notes?: string
  scale: string
  status: "ok" | "mismatch" | "error"
  detail?: string
  failures?: Partial<Record<ContenderName, string>>
  timings: Partial<Record<ContenderName, Timing>>
}

interface RunFile {
  generatedAt: string
  scales: string[]
  node: string
  results: ScenarioResult[]
}

type CloudSide = "supabase" | "neo4j"
interface CloudFile {
  generatedAt: string
  mode: "local" | "cloud"
  note: string
  node: string
  iterations: number
  warmup: number
  durationSeconds: number
  skippedNotInGraph: number
  paths: { path: string; title: string }[]
  summary: Record<
    string,
    { users: number; basis?: "single-user" | "per-user-medians"; supabase: Timing; neo4j: Timing; neo4jSpeedup: number }
  >
  users: {
    user: string
    boxes: number
    deepestDepth: number
    paths: Record<string, { status: string; detail?: string; timings: Partial<Record<CloudSide, Timing>> }>
  }[]
}

function readJson<T>(name: string): T | null {
  const path = join(resultsDir, name)
  if (!existsSync(path)) return null
  return JSON.parse(readFileSync(path, "utf8")) as T
}

/** Text safe inside a markdown table cell. */
function cell(text: string, max = 160): string {
  const flat = text.replace(/\s+/g, " ").replace(/\|/g, "/").trim()
  return flat.length > max ? flat.slice(0, max - 1) + "…" : flat
}

function timingCell(timing: Timing | undefined, failure: string | undefined): string {
  if (timing) return `${timing.p50} / ${timing.p95}`
  if (failure) return `**FAILS**`
  return "n/a"
}

function speedup(base: Timing | undefined, other: Timing | undefined): string {
  if (!base || !other || other.p50 <= 0) return "n/a"
  const ratio = base.p50 / other.p50
  const text = ratio >= 10 ? ratio.toFixed(0) : ratio >= 1 ? ratio.toFixed(1) : ratio.toFixed(2)
  return ratio >= 1 ? `${text}x faster` : `${text}x (slower)`
}

/** Text between `<!-- NAME:start -->` and `<!-- NAME:end -->` in the current report, if any. */
function preserved(existing: string, name: string): string | null {
  const start = `<!-- ${name}:start -->`
  const end = `<!-- ${name}:end -->`
  const from = existing.indexOf(start)
  const to = existing.indexOf(end, from + start.length)
  if (from < 0 || to < 0) return null
  return existing.slice(from + start.length, to)
}

function handWritten(existing: string, name: string, placeholder: string): string[] {
  const kept = preserved(existing, name)
  return [
    `<!-- ${name}:start -->`,
    kept !== null ? kept.replace(/^\s*\n/, "").replace(/\s+$/, "") : `<!-- ${name} --> ${placeholder}`,
    `<!-- ${name}:end -->`,
  ]
}

function composeImages(): Record<string, string> {
  const images: Record<string, string> = {}
  const path = join(repoRoot, "bench", "docker-compose.yml")
  if (!existsSync(path)) return images
  const lines = readFileSync(path, "utf8").split(/\r?\n/)
  let service = ""
  lines.forEach((line) => {
    const serviceMatch = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line)
    if (serviceMatch) service = serviceMatch[1]
    const imageMatch = /^\s+image:\s*(\S+)/.exec(line)
    if (imageMatch && service) images[service] = imageMatch[1]
  })
  return images
}

function collectResults(): { results: ScenarioResult[]; runs: RunFile[] } {
  const runs = ["latest-s.json", "latest-m.json", "latest-l.json", "latest-all.json"]
    .map((name) => readJson<RunFile>(name))
    .filter((run): run is RunFile => run !== null)
    .sort((a, b) => a.generatedAt.localeCompare(b.generatedAt))
  // Newest run wins for a scenario at a scale.
  const byKey = new Map<string, ScenarioResult>()
  runs.forEach((run) => run.results.forEach((result) => byKey.set(`${result.scenario}@${result.scale}`, result)))
  const results = Array.from(byKey.values()).sort(
    (a, b) => a.scenario.localeCompare(b.scenario) || SCALE_ORDER.indexOf(a.scale) - SCALE_ORDER.indexOf(b.scale)
  )
  return { results, runs }
}

function groupOf(scenario: string): string {
  return scenario.split("-")[0]
}

function localSection(results: ScenarioResult[]): string[] {
  const lines: string[] = []
  if (results.length === 0) {
    return ["No local results yet. Run `npm run bench -- --scale all`, then `npx tsx bench/report.ts`.", ""]
  }
  const groups = Array.from(new Set(results.map((result) => groupOf(result.scenario))))
  groups.forEach((group) => {
    const members = results.filter((result) => groupOf(result.scenario) === group)
    lines.push(`### ${group}`, "")
    const scenarios = Array.from(new Set(members.map((result) => result.scenario)))
    scenarios.forEach((name) => {
      const first = members.find((result) => result.scenario === name)!
      lines.push(`- \`${name}\`: ${cell(first.title, 300)}${first.notes ? ` _${cell(first.notes, 400)}_` : ""}`)
    })
    lines.push(
      "",
      "| Scenario | Scale | App today p50 / p95 (ms) | Best SQL p50 / p95 | Cypher p50 / p95 | Cypher vs app | Best SQL vs app | Fastest |",
      "|---|---|---|---|---|---|---|---|"
    )
    members.forEach((result) => {
      if (result.status !== "ok") {
        lines.push(
          `| ${result.scenario} | ${result.scale} | **${result.status.toUpperCase()}**: ${cell(result.detail ?? "")} | | | | | |`
        )
        return
      }
      const failures = result.failures ?? {}
      const ranked = CONTENDERS.filter((name) => result.timings[name]).sort(
        (a, b) => result.timings[a]!.p50 - result.timings[b]!.p50
      )
      lines.push(
        `| ${result.scenario} | ${result.scale} | ${timingCell(result.timings.app, failures.app)} | ${timingCell(result.timings.sql, failures.sql)} | ${timingCell(
          result.timings.cypher,
          failures.cypher
        )} | ${speedup(result.timings.app, result.timings.cypher)} | ${speedup(result.timings.app, result.timings.sql)} | ${ranked[0] ?? "n/a"} |`
      )
    })
    lines.push("")
  })

  const failing: string[] = []
  results.forEach((result) => {
    const failures = result.failures ?? {}
    CONTENDERS.forEach((name) => {
      if (failures[name])
        failing.push(`| ${result.scenario} | ${result.scale} | ${name} | ${cell(failures[name]!, 240)} |`)
    })
    if (result.status !== "ok")
      failing.push(
        `| ${result.scenario} | ${result.scale} | (whole scenario: ${result.status}) | ${cell(result.detail ?? "", 240)} |`
      )
  })
  lines.push("### Contenders that fail", "")
  if (failing.length === 0) lines.push("None: every contender answered, and agreed, at every scale it ran.", "")
  else lines.push("| Scenario | Scale | Contender | Reason |", "|---|---|---|---|", ...failing, "")
  return lines
}

function cloudSection(cloud: CloudFile | null): string[] {
  if (!cloud) {
    return [
      "Not run yet. From the main checkout, after importing the real data into Aura:",
      "",
      "```",
      "node --env-file=.env.local --import tsx bench/cloud/run.ts",
      "npx tsx bench/report.ts",
      "```",
      "",
    ]
  }
  const lines: string[] = []
  if (cloud.mode === "local") {
    lines.push(
      "> **These are not cloud numbers.** `cloud-latest.json` comes from `bench/cloud/run.ts --local`: both sides were the local Docker stack with the synthetic scale-s focus user. It proves the harness works; rerun it against the hosted services for the real comparison.",
      ""
    )
  }
  const userCount = cloud.users.length
  lines.push(
    `Run ${cloud.generatedAt.slice(0, 16).replace("T", " ")} UTC, ${cloud.mode} mode, Node ${cloud.node}: ${userCount} user(s) with at least one box or item` +
      `${cloud.skippedNotInGraph ? ` (${cloud.skippedNotInGraph} more not in the graph, skipped)` : ""}, ${cloud.iterations} interleaved calls per path per user after ${cloud.warmup} warm-up round(s), ${cloud.durationSeconds} s in all.`,
    "",
    "Where several users were timed on a path, each user's p50 is taken first and the row gives the p50 and p95 of those per-user medians, so one large collection does not dominate; a row marked _(1 user)_ gives that user's own p50 and p95." +
      " The Supabase side is supabase-js with the service-role key through PostgREST, calling the app's own loaders; the Neo4j side is one Cypher statement through `lib/graph` (auto-commit, READ). Both sides were checked to return the same answer for each user before timing.",
    "",
    "| Path | What is compared | Users timed | Supabase p50 / p95 (ms) | Neo4j p50 / p95 (ms) | Neo4j vs Supabase |",
    "|---|---|---|---|---|---|"
  )
  cloud.paths.forEach(({ path, title }) => {
    const row = cloud.summary[path]
    if (!row) {
      lines.push(`| ${path} | ${cell(title)} | 0 | n/a | n/a | n/a |`)
      return
    }
    lines.push(
      `| ${path} | ${cell(title)} | ${row.users}${row.basis === "single-user" ? " _(1 user)_" : ""} | ${row.supabase.p50} / ${row.supabase.p95} | ${row.neo4j.p50} / ${row.neo4j.p95} | ${speedup(row.supabase, row.neo4j)} |`
    )
  })
  lines.push("")
  const notTimed: string[] = []
  cloud.users.forEach((user) =>
    Object.keys(user.paths).forEach((path) => {
      const result = user.paths[path]
      if (result.status === "mismatch" || result.status === "error")
        notTimed.push(`| ${user.user} | ${path} | ${result.status} | ${cell(result.detail ?? "", 200)} |`)
    })
  )
  if (notTimed.length > 0) {
    lines.push(
      "Paths not timed because the two sides disagreed or failed:",
      "",
      "| User | Path | Status | Detail |",
      "|---|---|---|---|",
      ...notTimed,
      ""
    )
  }
  return lines
}

function main() {
  // Line endings normalised, so a checkout with CRLF keeps the hand-written text intact.
  const existing = existsSync(reportPath) ? readFileSync(reportPath, "utf8").replace(/\r\n/g, "\n") : ""
  const { results, runs } = collectResults()
  const cloud = readJson<CloudFile>("cloud-latest.json")
  const images = composeImages()
  const cpus = os.cpus()
  const scales = SCALE_ORDER.filter((scale) => results.some((result) => result.scale === scale))
  const newest = runs.length > 0 ? runs[runs.length - 1] : null

  const lines: string[] = [
    "# Neo4j experiment: benchmark report",
    "",
    "<!-- Generated by `npx tsx bench/report.ts` from bench/results/*.json. Edit only between the VERDICT and NOTES markers; everything else is rewritten. -->",
    "",
    "## Verdict",
    "",
    ...handWritten(existing, "VERDICT", "_To be written by hand once the full local and cloud runs are in._"),
    "",
    "## Method",
    "",
    "Every scenario answers one question the app asks, three ways (`bench/lib/scenario.ts`):",
    "",
    "- **app**: what the code does today: the existing TypeScript through supabase-js and PostgREST, as the signed-in focus user (RLS, triggers and SQL functions are the real ones).",
    "- **best SQL**: the best single Postgres statement for the same answer (typically a recursive CTE), sent directly over a pooled connection. It shows what Postgres could do if the app were rewritten, without changing database.",
    "- **cypher**: the same answer from Neo4j, one statement where possible, through `lib/graph` (auto-commit).",
    "",
    "Before anything is timed, the runner checks that every contender returns the same normalised answer (ids, counts, sums). A contender that disagrees makes the scenario a **MISMATCH**, and is not timed; a contender that throws at a scale is reported as **FAILS** and the others are still timed. Timed calls are interleaved, rotating the order every round, after a warm-up of max(2, n/5) rounds; n is 30 calls per contender (10 at scale l) unless the scenario sets its own.",
    "",
    "Speed-ups are p50 ratios against the app path: `4x faster` means the contender's median was a quarter of the app's.",
    "",
    `Data: synthetic collections from \`bench/seed/generate.ts\`; scales s (60 boxes, 1,000 items), m (800 boxes, 20,000 items), l (6,000 boxes, 150,000 items) for the focus user, plus friends and strangers. Scales in this report: ${scales.length > 0 ? scales.join(", ") : "none yet"}.`,
    "",
    "Machine and versions (all on one machine, local Docker; no network between the client and the databases):",
    "",
    `- ${cpus.length > 0 ? `${cpus[0].model.trim()}, ${cpus.length} logical cores` : "CPU unknown"}, ${Math.round(os.totalmem() / 1024 ** 3)} GB RAM, ${os.type()} ${os.release()} (the machine that generated this report)`,
    `- Node ${newest?.node ?? process.version}`,
    `- Postgres \`${images.postgres ?? "unknown"}\`, PostgREST \`${images.postgrest ?? "unknown"}\`, Neo4j \`${images.neo4j ?? "unknown"}\` (bench/docker-compose.yml)`,
    `- Results: ${runs.length > 0 ? runs.map((run) => `${run.scales.join("+")} run at ${run.generatedAt.slice(0, 16).replace("T", " ")} UTC`).join("; ") : "none"}`,
    "",
    "## Local results",
    "",
    "Times in milliseconds, p50 / p95. One table per scenario group across scales.",
    "",
    ...localSection(results),
    "## Cloud: Supabase project vs Aura on the real data",
    "",
    ...cloudSection(cloud),
    "## Notes",
    "",
    ...handWritten(existing, "NOTES", "_Caveats, surprises and follow-ups, written by hand._"),
    "",
  ]
  writeFileSync(reportPath, lines.join("\n"))
  console.log(
    `Wrote docs/neo4j-benchmark-report.md (${results.length} scenario result(s), cloud: ${cloud ? cloud.mode : "none"}).`
  )
}

main()
