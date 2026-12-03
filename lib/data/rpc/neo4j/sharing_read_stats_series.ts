/**
 * The arithmetic half of the `sharing_read_stats` port: given the items the
 * viewer may see the finances of, build the payload the SQL function builds
 * (final definition: `20261119100000_public_stats_match_owner_series.sql`,
 * buckets from `sharing_private.stats_buckets`).
 *
 * Dates are whole days counted from 1970-01-01 (proleptic Gregorian, as
 * Postgres `date`), so no JavaScript `Date` is involved and years below 100
 * keep their meaning. Money is summed in integer cents: every amount comes
 * from a `numeric(10,2)` column, so the sums equal Postgres' exact `numeric`
 * sums.
 */

export type StatsBucket = "day" | "month" | "year"

export interface StatsItem {
  /** `items.current_value` in cents, or null. */
  currentValue: number | null
  /** `items.acquisition_price` in cents, or null. */
  acquisitionPrice: number | null
  /** `items.acquisition_date` as a day number, or null. */
  acquisitionDay: number | null
  /**
   * The item's value points in `ORDER BY recorded_at, id` order, each with the
   * UTC calendar day of `recorded_at` and the value in cents.
   */
  points: { day: number; value: number }[]
}

export interface StatsPayload {
  currentValue: number
  totalAcquisition: number
  bucket: StatsBucket
  valueHistory: { date: string; value: number }[]
  acquisitionHistory: { date: string; cumulativeAcquisition: number }[]
}

// --- calendar ---------------------------------------------------------------

/** Day number of a proleptic Gregorian date (1970-01-01 is 0). */
export function dayFromCivil(year: number, month: number, day: number): number {
  const y = month <= 2 ? year - 1 : year
  const era = Math.floor(y / 400)
  const yearOfEra = y - era * 400
  const dayOfYear = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1
  const dayOfEra = yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear
  return era * 146097 + dayOfEra - 719468
}

/** The date of a day number. */
export function civilFromDay(dayNumber: number): { year: number; month: number; day: number } {
  const z = dayNumber + 719468
  const era = Math.floor(z / 146097)
  const dayOfEra = z - era * 146097
  const yearOfEra = Math.floor(
    (dayOfEra - Math.floor(dayOfEra / 1460) + Math.floor(dayOfEra / 36524) - Math.floor(dayOfEra / 146096)) / 365
  )
  const dayOfYear = dayOfEra - (365 * yearOfEra + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100))
  const mp = Math.floor((5 * dayOfYear + 2) / 153)
  const day = dayOfYear - Math.floor((153 * mp + 2) / 5) + 1
  const month = mp < 10 ? mp + 3 : mp - 9
  return { year: yearOfEra + era * 400 + (month <= 2 ? 1 : 0), month, day }
}

function pad(value: number, width: number): string {
  return String(value).padStart(width, "0")
}

/** A day number as Postgres prints a `date` in JSON (`YYYY-MM-DD`, at least four year digits). */
export function formatDay(dayNumber: number): string {
  const { year, month, day } = civilFromDay(dayNumber)
  return `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}`
}

/**
 * Parse `YYYY-MM-DD` into a day number; null when malformed or not a real
 * date. Also takes the signed and longer years Neo4j prints (`-0044-03-15`,
 * astronomical numbering: year 0 is 1 BC).
 */
export function parseDay(value: string): number | null {
  const match = /^([+-]?)(\d{4,})-(\d{2})-(\d{2})$/.exec(value)
  if (!match) return null
  const year = (match[1] === "-" ? -1 : 1) * Number(match[2])
  const month = Number(match[3])
  const day = Number(match[4])
  if (month < 1 || month > 12 || day < 1) return null
  const dayNumber = dayFromCivil(year, month, day)
  const back = civilFromDay(dayNumber)
  return back.year === year && back.month === month && back.day === day ? dayNumber : null
}

/** The UTC calendar day of an instant given in epoch seconds (`(recorded_at AT TIME ZONE 'utc')::date`). */
export function utcDayOfEpochSeconds(epochSeconds: number): number {
  return Math.floor(epochSeconds / 86400)
}

/** The current UTC calendar day (`(now() AT TIME ZONE 'utc')::date`). */
export function utcToday(now: number = Date.now()): number {
  return Math.floor(now / 86_400_000)
}

/** Postgres `date + interval 'n months'`: the day of month is clamped to the target month's length. */
function addMonths(dayNumber: number, months: number): number {
  const { year, month, day } = civilFromDay(dayNumber)
  const index = year * 12 + (month - 1) + months
  const targetYear = Math.floor(index / 12)
  const targetMonth = index - targetYear * 12 + 1
  const length =
    dayFromCivil(targetMonth === 12 ? targetYear + 1 : targetYear, targetMonth === 12 ? 1 : targetMonth + 1, 1) -
    dayFromCivil(targetYear, targetMonth, 1)
  return dayFromCivil(targetYear, targetMonth, Math.min(day, length))
}

// --- buckets ----------------------------------------------------------------

/** The bucket size and (possibly clamped) start the SQL picks for a date range. */
export function chooseBucket(start: number, end: number): { bucket: StatsBucket; start: number } {
  if (end - start + 1 <= 366) return { bucket: "day", start }
  const from = civilFromDay(start)
  const to = civilFromDay(end)
  if ((to.year - from.year) * 12 + to.month - from.month + 1 <= 366) return { bucket: "month", start }
  if (to.year - from.year + 1 > 366) return { bucket: "year", start: dayFromCivil(to.year - 365, 1, 1) }
  return { bucket: "year", start }
}

/** `sharing_private.stats_buckets(start, end, bucket)`: each bucket's date and its "as of" day. */
export function statsBuckets(start: number, end: number, bucket: StatsBucket): { date: number; asOf: number }[] {
  const out: { date: number; asOf: number }[] = []
  if (bucket === "day") {
    for (let day = start; day <= end; day++) out.push({ date: day, asOf: day })
    return out
  }
  const step = bucket === "month" ? 1 : 12
  const truncate = (dayNumber: number) => {
    const { year, month } = civilFromDay(dayNumber)
    return dayFromCivil(year, bucket === "month" ? month : 1, 1)
  }
  const last = truncate(end)
  for (let date = truncate(start); date <= last; date = addMonths(date, step)) {
    out.push({ date, asOf: Math.min(addMonths(date, step) - 1, end) })
  }
  return out
}

// --- payload ----------------------------------------------------------------

const money = (cents: number) => cents / 100 || 0

/**
 * The payload of `sharing_read_stats` for the permitted items. `from` / `to`
 * are the request's `p_from` / `p_to` (day numbers or null), `today` the UTC
 * day the request runs on.
 */
export function buildStatsPayload(
  items: StatsItem[],
  from: number | null,
  to: number | null,
  today: number
): StatsPayload {
  // start_d: p_from, else the earliest acquisition date or value point of a permitted item, capped at today.
  let start = from
  if (start === null) {
    start = today
    for (const item of items) {
      if (item.acquisitionDay !== null && item.acquisitionDay < start) start = item.acquisitionDay
      for (const point of item.points) if (point.day < start) start = point.day
    }
  }
  let end = to ?? today
  if (end < start) end = start
  const chosen = chooseBucket(start, end)
  const buckets = statsBuckets(chosen.start, end, chosen.bucket)

  const values = buckets.map(() => 0)
  const acquisitions = buckets.map(() => 0)
  let currentValue = 0
  let totalAcquisition = 0
  for (const item of items) {
    const current = item.currentValue ?? 0
    currentValue += current
    totalAcquisition += item.acquisitionPrice ?? 0
    const hasHistory = item.points.length > 0
    // Buckets and points both ascend, so one sweep finds each bucket's latest point at or before its as-of day.
    let next = 0
    let latest: number | null = null
    for (let index = 0; index < buckets.length; index++) {
      const asOf = buckets[index].asOf
      while (next < item.points.length && item.points[next].day <= asOf) {
        latest = item.points[next].value
        next++
      }
      values[index] += latest !== null ? latest : asOf >= today || !hasHistory ? current : 0
      if (item.acquisitionDay !== null && item.acquisitionDay <= asOf) acquisitions[index] += item.acquisitionPrice ?? 0
    }
  }

  return {
    currentValue: money(currentValue),
    totalAcquisition: money(totalAcquisition),
    bucket: chosen.bucket,
    valueHistory: buckets.map((entry, index) => ({ date: formatDay(entry.date), value: money(values[index]) })),
    acquisitionHistory: buckets.map((entry, index) => ({
      date: formatDay(entry.date),
      cumulativeAcquisition: money(acquisitions[index]),
    })),
  }
}
