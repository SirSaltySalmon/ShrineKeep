import { describe, expect, it } from "vitest"
import { getGraphDatabase, getGraphDriver } from "./driver"
import { HEARTBEAT_LABEL, writeGraphHeartbeat } from "./heartbeat"
import { graphImportChecks } from "./import/guard"
import { readRows } from "./tx"

describe("graph heartbeat", () => {
  it("keeps one node and counts its beats", async () => {
    const first = await writeGraphHeartbeat()
    const second = await writeGraphHeartbeat()
    expect(second.beats).toBe(first.beats + 1)
    expect(Date.parse(second.at)).toBeGreaterThanOrEqual(Date.parse(first.at))
    const rows = await readRows(`MATCH (h:${HEARTBEAT_LABEL}) RETURN count(h) AS n`)
    expect(Number(rows[0].n)).toBe(1)
  })

  it("is not what makes a graph count as non-empty for the importer", async () => {
    await writeGraphHeartbeat()
    const others = await readRows(`MATCH (n) WHERE NOT n:${HEARTBEAT_LABEL} WITH n LIMIT 1 RETURN count(n) AS n`)
    const empty = await graphImportChecks(getGraphDriver(), getGraphDatabase()).graphIsEmpty()
    expect(empty).toBe(Number(others[0].n) === 0)
  })
})
