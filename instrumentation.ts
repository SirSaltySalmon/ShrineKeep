import * as Sentry from "@sentry/nextjs";

export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    await import("./sentry.server.config");
    // Graph failures that routes catch and answer themselves never reach
    // `onRequestError`; the graph layer reports them here. The reporter gets a
    // sanitized error and the operation name, never the statement's parameters.
    const { neo4jErrorCode, setGraphErrorReporter, wasGraphErrorReported } = await import("./lib/graph/observe");
    setGraphErrorReporter((error, context) => {
      Sentry.captureException(error, { tags: { graph_operation: context.operation } });
    });
    // A graph error a route lets escape also reaches `onRequestError`, with the
    // server's message, which can quote statement values. Drop the copy the
    // graph layer already sent, and reduce any other Neo4j error to its code.
    Sentry.addEventProcessor((event, hint) => {
      const original = hint.originalException;
      if (wasGraphErrorReported(original)) return null;
      const code = neo4jErrorCode(original);
      if (code !== undefined) {
        for (const value of event.exception?.values ?? []) {
          if (value.type === "Neo4jError") value.value = code;
        }
      }
      return event;
    });
    // Clone/dev wakeup: Vercel cron does not run against db-clones. Production
    // uses vercel.json. Opt-in only, so a self-hosted or preview server holding
    // CRON_SECRET does not start collecting media on its own.
    if (!process.env.VERCEL && process.env.MEDIA_GC_DEV_WAKEUP === "true") {
      const secret = process.env.CRON_SECRET ?? process.env.MEDIA_GC_WORKER_SECRET
      if (secret && secret.length >= 32) {
        const origin = "http://127.0.0.1:3000"
        setInterval(() => {
          void fetch(`${origin.replace(/\/$/, "")}/api/media/gc`, {
            method: "GET",
            headers: { Authorization: `Bearer ${secret}` },
          }).catch(() => undefined)
        }, 60_000)
      }
    }
  }

  if (process.env.NEXT_RUNTIME === "edge") {
    await import("./sentry.edge.config");
  }
}

export const onRequestError = Sentry.captureRequestError;
