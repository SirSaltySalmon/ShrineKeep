import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Neo4jError } from "neo4j-driver"

const run = vi.fn()
const executeWrite = vi.fn()
const commit = vi.fn()
const rollback = vi.fn()
const sessionOptions: unknown[] = []

vi.mock("./driver", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./driver")>()
  return {
    ...actual,
    getGraphDatabase: () => "neo4j",
    getGraphDriver: () => ({
      session: (options: unknown) => {
        sessionOptions.push(options)
        return {
          run,
          executeRead: executeWrite,
          beginTransaction: () => ({ run, commit, rollback, isOpen: () => true }),
          close: vi.fn().mockResolvedValue(undefined),
        }
      },
    }),
  }
})

import {
  GraphDomainError,
  graphWrite,
  isRetryableReadError,
  isRetryableWriteError,
  readRows,
  retryDelayMs,
  writeRows,
} from "./tx"
import { isReportableGraphError, neo4jErrorCode, setGraphErrorReporter, wasGraphErrorReported } from "./observe"

function neo4jError(code: string, message = `failed: ${code}`): Neo4jError {
  return new Neo4jError(message, code, "50N42", "error: general processing exception")
}

const ok = { records: [{ toObject: () => ({ ok: 1 }) }] }

beforeEach(() => {
  run.mockReset()
  executeWrite.mockReset()
  commit.mockReset().mockResolvedValue(undefined)
  rollback.mockReset().mockResolvedValue(undefined)
  sessionOptions.length = 0
})

afterEach(() => {
  setGraphErrorReporter(undefined)
})

describe("write retry predicate", () => {
  it("retries what the server rolled back", () => {
    expect(isRetryableWriteError(neo4jError("Neo.TransientError.Transaction.DeadlockDetected"))).toBe(true)
    expect(isRetryableWriteError(neo4jError("Neo.TransientError.General.DatabaseUnavailable"))).toBe(true)
    expect(isRetryableWriteError(neo4jError("Neo.ClientError.Security.AuthorizationExpired"))).toBe(true)
  })

  it("never retries a lost connection: the write may have committed", () => {
    expect(isRetryableWriteError(neo4jError("ServiceUnavailable"))).toBe(false)
    expect(isRetryableWriteError(neo4jError("SessionExpired"))).toBe(false)
    expect(isRetryableWriteError(neo4jError("Neo.ClientError.Transaction.Terminated"))).toBe(false)
    expect(isRetryableWriteError(neo4jError("Neo.ClientError.Statement.SyntaxError"))).toBe(false)
    expect(isRetryableWriteError(new Error("Neo.TransientError.Fake"))).toBe(false)
  })

  it("leaves reads on the driver's rule", () => {
    expect(isRetryableReadError(neo4jError("ServiceUnavailable"))).toBe(true)
    expect(isRetryableReadError(neo4jError("SessionExpired"))).toBe(true)
    expect(isRetryableReadError(neo4jError("Neo.TransientError.Transaction.DeadlockDetected"))).toBe(true)
    expect(isRetryableReadError(neo4jError("Neo.ClientError.Statement.SyntaxError"))).toBe(false)
  })

  it("backs off with bounded jitter for writes and keeps the read delays", () => {
    expect(retryDelayMs("READ", 0)).toBe(50)
    expect(retryDelayMs("READ", 1)).toBe(100)
    expect(retryDelayMs("WRITE", 0, () => 0)).toBe(50)
    expect(retryDelayMs("WRITE", 1, () => 0.999)).toBe(149)
  })
})

describe("auto-commit statements", () => {
  it("runs a write again after a transient error", async () => {
    run.mockRejectedValueOnce(neo4jError("Neo.TransientError.Transaction.DeadlockDetected")).mockResolvedValueOnce(ok)
    await expect(writeRows("RETURN 1 AS ok")).resolves.toEqual([{ ok: 1 }])
    expect(run).toHaveBeenCalledTimes(2)
  })

  it("does not run a write again after the connection dropped", async () => {
    run.mockRejectedValueOnce(neo4jError("ServiceUnavailable")).mockResolvedValueOnce(ok)
    await expect(writeRows("RETURN 1 AS ok")).rejects.toMatchObject({ code: "ServiceUnavailable" })
    expect(run).toHaveBeenCalledTimes(1)
  })

  it("gives up on a write after two retries", async () => {
    run.mockRejectedValue(neo4jError("Neo.TransientError.Transaction.LockAcquisitionFailed"))
    await expect(writeRows("RETURN 1 AS ok")).rejects.toBeInstanceOf(Neo4jError)
    expect(run).toHaveBeenCalledTimes(3)
  })

  it("still retries a read after the connection dropped", async () => {
    run.mockRejectedValueOnce(neo4jError("SessionExpired")).mockResolvedValueOnce(ok)
    await expect(readRows("RETURN 1 AS ok")).resolves.toEqual([{ ok: 1 }])
    expect(run).toHaveBeenCalledTimes(2)
  })
})

describe("write transactions", () => {
  it("retries a failure before the commit: nothing was applied", async () => {
    const work = vi
      .fn()
      .mockRejectedValueOnce(neo4jError("ServiceUnavailable"))
      .mockResolvedValueOnce("done")
    await expect(graphWrite(work)).resolves.toBe("done")
    expect(work).toHaveBeenCalledTimes(2)
    expect(rollback).toHaveBeenCalledTimes(1)
    expect(commit).toHaveBeenCalledTimes(1)
  })

  it("does not retry when the connection drops during the commit", async () => {
    commit.mockRejectedValueOnce(neo4jError("ServiceUnavailable"))
    const work = vi.fn().mockResolvedValue("done")
    await expect(graphWrite(work)).rejects.toMatchObject({ code: "ServiceUnavailable" })
    expect(work).toHaveBeenCalledTimes(1)
  })

  it("retries a commit the server rolled back", async () => {
    commit.mockRejectedValueOnce(neo4jError("Neo.TransientError.Transaction.DeadlockDetected"))
    const work = vi.fn().mockResolvedValue("done")
    await expect(graphWrite(work)).resolves.toBe("done")
    expect(work).toHaveBeenCalledTimes(2)
  })

  it("does not retry the app's own errors", async () => {
    const work = vi.fn().mockRejectedValue(new GraphDomainError("privacy_conflict"))
    await expect(graphWrite(work)).rejects.toBeInstanceOf(GraphDomainError)
    expect(work).toHaveBeenCalledTimes(1)
  })
})

describe("error reporting", () => {
  it("reports a graph failure once, without the statement's parameters or the server message", async () => {
    const reporter = vi.fn()
    setGraphErrorReporter(reporter)
    run.mockRejectedValue(neo4jError("Neo.ClientError.Statement.TypeError", "Expected 'secret-token' to be a Long"))

    await expect(writeRows("MATCH (u:User {id: $userId}) RETURN u", { userId: "secret-user-id" })).rejects.toThrow()

    expect(reporter).toHaveBeenCalledTimes(1)
    const [reported, context] = reporter.mock.calls[0]
    expect(context).toEqual({ operation: "writeRows" })
    expect(reported).toBeInstanceOf(Error)
    expect(reported.message).toBe("Neo.ClientError.Statement.TypeError")
    const serialized = JSON.stringify([reported.message, reported.stack, context])
    expect(serialized).not.toContain("secret-user-id")
    expect(serialized).not.toContain("secret-token")
    expect(serialized).not.toContain("$userId")
  })

  it("reports an outage of a read", async () => {
    const reporter = vi.fn()
    setGraphErrorReporter(reporter)
    run.mockRejectedValue(neo4jError("ServiceUnavailable"))
    await expect(readRows("RETURN 1")).rejects.toThrow()
    expect(reporter).toHaveBeenCalledTimes(1)
    expect(reporter.mock.calls[0][1]).toEqual({ operation: "readRows" })
  })

  it("does not report the app's own domain errors or constraint conflicts", async () => {
    const reporter = vi.fn()
    setGraphErrorReporter(reporter)

    await expect(
      graphWrite(async () => {
        throw new GraphDomainError("privacy_conflict")
      })
    ).rejects.toBeInstanceOf(GraphDomainError)

    run.mockRejectedValueOnce(neo4jError("Neo.ClientError.Schema.ConstraintValidationFailed"))
    await expect(writeRows("CREATE (:Tag {name: $name})", { name: "x" })).rejects.toThrow()

    expect(reporter).not.toHaveBeenCalled()
  })

  it("reports a programming error inside a transaction callback", async () => {
    const reporter = vi.fn()
    setGraphErrorReporter(reporter)
    await expect(
      graphWrite(async () => {
        throw new TypeError("cannot read properties of undefined")
      })
    ).rejects.toBeInstanceOf(TypeError)
    expect(reporter).toHaveBeenCalledWith(expect.any(TypeError), { operation: "graphWrite" })
  })

  it("never lets a failing reporter replace the original error", async () => {
    setGraphErrorReporter(() => {
      throw new Error("reporter down")
    })
    run.mockRejectedValue(neo4jError("ServiceUnavailable"))
    await expect(readRows("RETURN 1")).rejects.toMatchObject({ code: "ServiceUnavailable" })
  })

  it("reports an error once and marks it, so the request hook can drop the copy", async () => {
    const reporter = vi.fn()
    setGraphErrorReporter(reporter)
    const failure = neo4jError("ServiceUnavailable")
    run.mockRejectedValue(failure)
    await expect(readRows("RETURN 1")).rejects.toBe(failure)
    expect(wasGraphErrorReported(failure)).toBe(true)
    expect(Object.keys(failure)).not.toContain("shrinekeep.graph.reported")
    expect(neo4jErrorCode(failure)).toBe("ServiceUnavailable")
    expect(neo4jErrorCode(new Error("x"))).toBeUndefined()
  })

  it("lets a health probe opt out of reporting", async () => {
    const reporter = vi.fn()
    setGraphErrorReporter(reporter)
    run.mockRejectedValue(neo4jError("ServiceUnavailable"))
    await expect(readRows("RETURN 1", {}, { report: false })).rejects.toThrow()
    expect(reporter).not.toHaveBeenCalled()
  })

  it("classifies errors", () => {
    expect(isReportableGraphError(neo4jError("ServiceUnavailable"))).toBe(true)
    expect(isReportableGraphError(new GraphDomainError("item_limit_reached:1:1"))).toBe(false)
    expect(isReportableGraphError(new Error("item_not_found"))).toBe(false)
  })
})
