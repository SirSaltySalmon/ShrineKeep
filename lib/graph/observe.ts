import { Neo4jError } from "neo4j-driver"
import { GraphNotConfiguredError } from "./driver"

/**
 * Reports graph failures to whatever error service the app registers, so
 * `lib/graph` and the scripts that import it stay free of Sentry. The app
 * registers a reporter from `instrumentation.ts`; without one nothing is sent.
 *
 * Most routes catch their errors and answer with a status code, so Sentry's
 * `onRequestError` never sees a graph outage. Reporting at the graph layer
 * catches those.
 */

/** Which `lib/graph/tx.ts` entry point failed. Never the statement or its parameters. */
export interface GraphErrorContext {
  operation: "graphRead" | "graphWrite" | "readRows" | "writeRows"
}

export type GraphErrorReporter = (error: Error, context: GraphErrorContext) => void

/**
 * Kept on `globalThis`: Next.js loads `instrumentation.ts` and the route
 * handlers as separate bundles, each with its own copy of this module.
 */
const holderKey = Symbol.for("shrinekeep.graph.errorReporter")
type Holder = { reporter?: GraphErrorReporter }
const globalStore = globalThis as unknown as Record<symbol, Holder | undefined>

function holder(): Holder {
  return globalStore[holderKey] ?? (globalStore[holderKey] = {})
}

/** Register the reporter (pass `undefined` to remove it). */
export function setGraphErrorReporter(reporter: GraphErrorReporter | undefined): void {
  holder().reporter = reporter
}

/** Constraint violations are answered as domain conflicts (a taken name or token), not outages. */
const EXPECTED_NEO4J_CODES = ["Neo.ClientError.Schema.ConstraintValidationFailed"]

/**
 * Whether a failure is the graph's or the code's fault rather than the app's
 * own typed answer (`GraphDomainError`, `GraphUserMissingError`, not-found
 * and validation errors thrown inside a transaction callback). Those are part
 * of normal operation and are not reported.
 */
export function isReportableGraphError(error: unknown): boolean {
  if (error instanceof Neo4jError) return EXPECTED_NEO4J_CODES.indexOf(error.code) === -1
  if (error instanceof GraphNotConfiguredError) return true
  // Programming errors inside a transaction callback.
  return (
    error instanceof TypeError ||
    error instanceof ReferenceError ||
    error instanceof RangeError ||
    error instanceof SyntaxError
  )
}

/**
 * The error as reported. A server message can quote the values a statement
 * worked on (a property in a type error, a key in a conflict), so a Neo4j
 * error is reduced to its code; the stack is kept.
 */
function sanitize(error: Error): Error {
  if (!(error instanceof Neo4jError)) return error
  const reported = new Error(error.code || "Neo4jError")
  reported.name = "Neo4jError"
  reported.stack = `Neo4jError: ${reported.message}${stackFrames(error.stack)}`
  return reported
}

/** The frames of a stack, without its first line (which repeats the message). */
function stackFrames(stack: string | undefined): string {
  if (!stack) return ""
  const newline = stack.indexOf("\n")
  return newline === -1 ? "" : stack.slice(newline)
}

/** Set on an error once the graph layer reported it. `Symbol.for`, so every bundle sees the same key. */
const REPORTED = Symbol.for("shrinekeep.graph.reported")

/**
 * Whether the graph layer already reported this error. An error a route does
 * not catch reaches Sentry's `onRequestError` too; the app's event processor
 * drops that second, unsanitized copy.
 */
export function wasGraphErrorReported(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as Record<symbol, unknown>)[REPORTED] === true
}

/**
 * The code of a Neo4j driver error, or undefined for anything else. Checked by
 * shape, not `instanceof`: each Next.js bundle can hold its own copy of the driver.
 */
export function neo4jErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined
  const { name, code } = error as { name?: unknown; code?: unknown }
  return name === "Neo4jError" && typeof code === "string" ? code : undefined
}

function markReported(error: unknown): void {
  try {
    Object.defineProperty(error, REPORTED, { value: true, enumerable: false })
  } catch {
    // A frozen error is reported twice at worst.
  }
}

/**
 * Report `error` if it is a graph or code failure. Never throws: a broken
 * reporter must not replace the error the caller is about to rethrow.
 */
export function reportGraphError(error: unknown, context: GraphErrorContext): void {
  const reporter = holder().reporter
  if (!reporter || !isReportableGraphError(error) || wasGraphErrorReported(error)) return
  markReported(error)
  try {
    reporter(sanitize(error as Error), { operation: context.operation })
  } catch {
    // Ignore: reporting is best effort.
  }
}
