import { writeRows } from "@/lib/graph/tx"
import { fail, ok, type GraphRpcHandler } from "./shared"
import { InvalidInputSyntaxError } from "./social_shared"

/**
 * Neo4j port of `public.social_retain_history(p_retention)` (final
 * definition: `20260907144600_social_list_reads.sql`).
 *
 * A maintenance job, not a user request, so it is not anchored on one user:
 * it removes every notification older than the retention that is resolved, or
 * is a read acceptance (pending unresolved requests stay however old), and
 * every expired `SocialRateLimit` node. One auto-committed statement that
 * deletes in batches (`IN TRANSACTIONS`), so a large backlog does not have to
 * fit in one transaction; unlike the SQL, an interrupted run keeps the batches
 * it finished, which is harmless for a retention job.
 */
const RETAIN = `
WITH datetime.truncate('microsecond', datetime.statement()) AS now
WITH now, now - duration({months: toInteger($months), days: toInteger($days), seconds: toInteger($seconds), nanoseconds: toInteger($nanoseconds)}) AS cutoff
OPTIONAL MATCH (n:Notification)
WHERE n.created_at < cutoff AND (n.resolved_at IS NOT NULL OR (n.kind = 'acceptance' AND n.read_at IS NOT NULL))
CALL (n) {
  WITH n WHERE n IS NOT NULL
  DETACH DELETE n
} IN TRANSACTIONS OF 5000 ROWS
WITH now, count(n) AS removed
OPTIONAL MATCH (expired:SocialRateLimit)
WHERE expired.expires_at < now
CALL (expired) {
  WITH expired WHERE expired IS NOT NULL
  DETACH DELETE expired
} IN TRANSACTIONS OF 5000 ROWS
RETURN removed, count(expired) AS expiredLimits`

type Interval = { months: number; days: number; micros: number }

const UNITS: Record<string, { months?: number; days?: number; micros?: number }> = {
  microsecond: { micros: 1 },
  millisecond: { micros: 1_000 },
  second: { micros: 1_000_000 },
  minute: { micros: 60_000_000 },
  hour: { micros: 3_600_000_000 },
  day: { days: 1 },
  week: { days: 7 },
  month: { months: 1 },
  year: { months: 12 },
  decade: { months: 120 },
  century: { months: 1_200 },
  millennium: { months: 12_000 },
}
const ALIASES: Record<string, string> = {
  us: "microsecond",
  usec: "microsecond",
  usecs: "microsecond",
  microseconds: "microsecond",
  ms: "millisecond",
  msec: "millisecond",
  msecs: "millisecond",
  milliseconds: "millisecond",
  s: "second",
  sec: "second",
  secs: "second",
  seconds: "second",
  m: "minute",
  min: "minute",
  mins: "minute",
  minutes: "minute",
  h: "hour",
  hr: "hour",
  hrs: "hour",
  hours: "hour",
  d: "day",
  days: "day",
  w: "week",
  weeks: "week",
  mon: "month",
  mons: "month",
  months: "month",
  y: "year",
  yr: "year",
  yrs: "year",
  years: "year",
  decades: "decade",
  centuries: "century",
  millennia: "millennium",
  millenniums: "millennium",
}

/**
 * The `interval` forms an operator would type: Postgres verbose
 * (`90 days`, `1 year 2 mons`, `@ 3 hours ago`, `12:30:00`, a bare number of
 * seconds) and ISO 8601 (`P90D`, `PT36H`). Anything else fails the cast as
 * PostgREST reports it.
 */
export function parseInterval(text: string): Interval | null {
  const source = text.trim().toLowerCase()
  if (source === "") return null
  const result: Interval = { months: 0, days: 0, micros: 0 }
  const add = (amount: number, unit: string) => {
    const spec = UNITS[ALIASES[unit] ?? unit]
    if (!spec || !Number.isFinite(amount)) return false
    // Fractions spill down as Postgres does: months to 30 days, days to 24 hours.
    const months = amount * (spec.months ?? 0)
    const wholeMonths = Math.trunc(months)
    const days = amount * (spec.days ?? 0) + (months - wholeMonths) * 30
    const wholeDays = Math.trunc(days)
    result.months += wholeMonths
    result.days += wholeDays
    result.micros += Math.round(amount * (spec.micros ?? 0) + (days - wholeDays) * 86_400_000_000)
    return true
  }

  const iso =
    /^p(?:(-?\d+(?:\.\d+)?)y)?(?:(-?\d+(?:\.\d+)?)m)?(?:(-?\d+(?:\.\d+)?)w)?(?:(-?\d+(?:\.\d+)?)d)?(?:t(?:(-?\d+(?:\.\d+)?)h)?(?:(-?\d+(?:\.\d+)?)m)?(?:(-?\d+(?:\.\d+)?)s)?)?$/.exec(
      source
    )
  if (iso) {
    if (source === "p" || source.endsWith("t")) return null
    const units = ["year", "month", "week", "day", "hour", "minute", "second"]
    for (let index = 0; index < units.length; index++) {
      const value = iso[index + 1]
      if (value !== undefined) add(Number(value), units[index])
    }
    return result
  }

  let rest = source.replace(/^@\s*/, "")
  let ago = false
  if (/\s+ago$/.test(rest)) {
    ago = true
    rest = rest.replace(/\s+ago$/, "")
  }
  const tokens = rest.split(/\s+/)
  let index = 0
  let matched = false
  while (index < tokens.length) {
    const token = tokens[index]
    const time = /^([+-])?(\d+):(\d{1,2})(?::(\d{1,2}(?:\.\d+)?))?$/.exec(token)
    if (time) {
      const sign = time[1] === "-" ? -1 : 1
      const micros = (Number(time[2]) * 3600 + Number(time[3]) * 60 + Number(time[4] ?? 0)) * 1_000_000
      result.micros += sign * Math.round(micros)
      index += 1
      matched = true
      continue
    }
    const joined = /^([+-]?\d+(?:\.\d+)?)([a-z]+)?$/.exec(token)
    if (!joined) return null
    const amount = Number(joined[1])
    let unit = joined[2]
    if (unit === undefined && index + 1 < tokens.length && /^[a-z]+$/.test(tokens[index + 1])) {
      unit = tokens[index + 1]
      index += 1
    }
    if (!add(amount, unit ?? "second")) return null
    index += 1
    matched = true
  }
  if (!matched) return null
  if (ago) {
    result.months = -result.months || 0
    result.days = -result.days || 0
    result.micros = -result.micros || 0
  }
  return result
}

/** Postgres orders intervals by months as 30 days and days as 24 hours. */
function isNegative(interval: Interval): boolean {
  return interval.months * 30 * 86_400_000_000 + interval.days * 86_400_000_000 + interval.micros < 0
}

const handler: GraphRpcHandler = async (args) => {
  // The SQL parameter defaults to 90 days when the argument is left out.
  const raw = args.p_retention === undefined ? "90 days" : args.p_retention
  if (raw === null) return fail("invalid_input", 400)
  const retention = parseInterval(String(raw))
  // Postgres reports a malformed interval as invalid_datetime_format.
  if (retention === null) throw new InvalidInputSyntaxError("interval", raw, "22007")
  if (isNegative(retention)) return fail("invalid_input", 400)

  const seconds = Math.trunc(retention.micros / 1_000_000)
  const [row] = await writeRows(RETAIN, {
    months: retention.months,
    days: retention.days,
    seconds,
    nanoseconds: (retention.micros - seconds * 1_000_000) * 1_000,
  })
  return ok({ removedNotifications: Number(row?.removed ?? 0) })
}

export default handler
