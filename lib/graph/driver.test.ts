import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const { driverFactory } = vi.hoisted(() => ({
  driverFactory: vi.fn(() => ({ close: vi.fn().mockResolvedValue(undefined) })),
}))

vi.mock("neo4j-driver", async (importOriginal) => {
  const actual = await importOriginal<typeof import("neo4j-driver")>()
  return { ...actual, default: { ...actual.default, driver: driverFactory } }
})

import { closeGraphDriver, getGraphDriver, GraphNotConfiguredError, isGraphConfigured } from "./driver"

describe("graph driver", () => {
  beforeEach(() => {
    vi.stubEnv("NEO4J_URI", "neo4j://unit-test.invalid:7687")
    vi.stubEnv("NEO4J_USERNAME", "neo4j")
    vi.stubEnv("NEO4J_PASSWORD", "unit-test")
    driverFactory.mockClear()
  })

  afterEach(async () => {
    await closeGraphDriver()
    vi.unstubAllEnvs()
  })

  it("fails fast on an unreachable server and bounds the driver's retries", async () => {
    await closeGraphDriver()
    getGraphDriver()
    expect(driverFactory).toHaveBeenCalledTimes(1)
    const config = (driverFactory.mock.calls[0] as unknown[])[2] as Record<string, unknown>
    expect(config).toMatchObject({
      connectionTimeout: 5_000,
      connectionAcquisitionTimeout: 10_000,
      connectionLivenessCheckTimeout: 30_000,
      maxTransactionRetryTime: 10_000,
      disableLosslessIntegers: true,
    })
    // The driver warns when acquisition is shorter than connecting.
    expect(config.connectionAcquisitionTimeout as number).toBeGreaterThanOrEqual(config.connectionTimeout as number)
  })

  it("raises a typed error when not configured", async () => {
    await closeGraphDriver()
    vi.stubEnv("NEO4J_PASSWORD", "")
    expect(isGraphConfigured()).toBe(false)
    expect(() => getGraphDriver()).toThrow(GraphNotConfiguredError)
  })
})
