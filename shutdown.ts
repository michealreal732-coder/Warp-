import type { IncomingMessage, ServerResponse } from "node:http";

// Graceful shutdown. Cloud Run sends SIGTERM when it scales an instance in or
// rolls out a new revision, then SIGKILLs it ~10 s later. Without a handler,
// node exits on SIGTERM at once: requests still running are cut off mid-write
// (the client sees a reset, a mutation may or may not have committed) and the
// pg pool's sockets are dropped instead of closed.
//
// Order matters: stop taking new connections, let the in-flight requests
// finish, and only then close the DB pool those requests are using.
// Closing the pool first would turn every in-flight query into a 500.
//
// Keep-alive is the subtle part. server.close() waits for every open socket,
// and the socket an in-flight request arrived on stays open AFTER its response
// (that is what keep-alive means), idling until keepAliveTimeout (5 s): measured
// at 6.2 s with a plain close(), most of Cloud Run's grace. So once draining:
//   1. responses that haven't sent headers get `Connection: close`, which tells
//      the client to drop the socket instead of sending another request on it;
//   2. idle sockets are swept every DRAIN_SWEEP_MS, for responses whose headers
//      had already gone out (streaming) when the signal arrived.

/** Under Cloud Run's 10 s SIGTERM→SIGKILL grace, leaving time to log and exit. */
export const SHUTDOWN_TIMEOUT_MS = 8_000;
const DRAIN_SWEEP_MS = 100;

/** The node:http surface this needs; @hono/node-server's serve() returns one. */
export interface DrainableServer {
  close(cb?: (err?: Error) => void): unknown;
  closeIdleConnections?(): void;
  on(event: "request", listener: (req: IncomingMessage, res: ServerResponse) => void): unknown;
}

export interface ShutdownOptions {
  server: DrainableServer;
  /** Releases DB resources once no request can still be using them. */
  closeDb: () => Promise<void>;
  timeoutMs?: number;
  exit?: (code: number) => void;
  log?: (msg: string, err?: unknown) => void;
}

function markClose(res: ServerResponse) {
  if (!res.headersSent) res.setHeader("connection", "close");
}

/** Returns `shutdown(signal)`. Call it when the server is created: it starts
 * tracking in-flight responses right away. Repeated signals are ignored — a
 * second SIGTERM (or Ctrl-C twice in dev) must not close the pool under a
 * request the first one is still waiting for. */
export function createShutdown({
  server,
  closeDb,
  timeoutMs = SHUTDOWN_TIMEOUT_MS,
  exit = (code) => process.exit(code),
  log = (msg, err) => (err === undefined ? console.log(msg) : console.error(msg, err)),
}: ShutdownOptions): (signal: string) => void {
  let draining = false;
  const inflight = new Set<ServerResponse>();
  server.on("request", (_req, res) => {
    inflight.add(res);
    res.once("close", () => inflight.delete(res));
    // A request that arrives on an already-open keep-alive socket after the
    // signal is still served, but it's the last one on that socket.
    if (draining) markClose(res);
  });

  return (signal) => {
    if (draining) return;
    draining = true;
    log(`[server] ${signal} received — draining in-flight requests`);
    for (const res of inflight) markClose(res);

    // A request that never ends (a hung upstream fetch, a slow client) must not
    // hold the process until SIGKILL: exit non-zero so it shows up in logs.
    // Logged with an error so it lands on stderr (severity ERROR on Cloud Run):
    // requests are being dropped, which an INFO line would hide from alerts.
    const timer = setTimeout(() => {
      log(
        "[server] shutdown timed out — exiting with requests still open",
        new Error(`drain exceeded ${timeoutMs} ms`),
      );
      exit(1);
    }, timeoutMs);
    timer.unref();
    const sweep = setInterval(() => server.closeIdleConnections?.(), DRAIN_SWEEP_MS);
    sweep.unref();

    const finish = async (err?: Error) => {
      clearInterval(sweep);
      // ERR_SERVER_NOT_RUNNING only means there was nothing left to drain.
      if (err) log("[server] close", err);
      try {
        await closeDb();
        clearTimeout(timer);
        log("[server] shutdown complete");
        exit(0);
      } catch (dbErr) {
        clearTimeout(timer);
        log("[server] closing the database failed", dbErr);
        exit(1);
      }
    };
    // close() ignores what its callback returns; finish() handles its own errors.
    server.close((err) => void finish(err));
    server.closeIdleConnections?.();
  };
}
