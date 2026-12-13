import { EventEmitter } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { Hono, type Context } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createShutdown } from "./shutdown";

afterEach(() => {
  vi.useRealTimers();
});

function fakeServer() {
  let onClose: ((err?: Error) => void) | undefined;
  return Object.assign(new EventEmitter(), {
    close: vi.fn((cb?: (err?: Error) => void) => {
      onClose = cb;
    }),
    closeIdleConnections: vi.fn(),
    /** Simulates the last in-flight request finishing. */
    drained: (err?: Error) => onClose?.(err),
  });
}

function fakeRes(headersSent = false) {
  return Object.assign(new EventEmitter(), { headersSent, setHeader: vi.fn() });
}

const flush = () => new Promise((r) => setImmediate(r));

describe("createShutdown", () => {
  it("closes the DB only after the server has drained, then exits 0", async () => {
    const server = fakeServer();
    const closeDb = vi.fn(async () => {});
    const exit = vi.fn();
    createShutdown({ server, closeDb, exit, log: () => {} })("SIGTERM");

    expect(server.close).toHaveBeenCalledTimes(1);
    expect(server.closeIdleConnections).toHaveBeenCalledTimes(1);
    await flush();
    // Requests are still running: the pool they use must stay open.
    expect(closeDb).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();

    server.drained();
    await flush();
    expect(closeDb).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("ignores a second signal while draining", async () => {
    const server = fakeServer();
    const closeDb = vi.fn(async () => {});
    const shutdown = createShutdown({ server, closeDb, exit: vi.fn(), log: () => {} });
    shutdown("SIGTERM");
    shutdown("SIGINT");
    shutdown("SIGTERM");
    expect(server.close).toHaveBeenCalledTimes(1);
  });

  it("exits 1 when closing the DB fails", async () => {
    const server = fakeServer();
    const exit = vi.fn();
    createShutdown({
      server,
      closeDb: async () => {
        throw new Error("end failed");
      },
      exit,
      log: () => {},
    })("SIGTERM");
    server.drained();
    await flush();
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("still closes the DB when close() reports the server was not running", async () => {
    const server = fakeServer();
    const closeDb = vi.fn(async () => {});
    const exit = vi.fn();
    createShutdown({ server, closeDb, exit, log: () => {} })("SIGTERM");
    server.drained(Object.assign(new Error("not running"), { code: "ERR_SERVER_NOT_RUNNING" }));
    await flush();
    expect(closeDb).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("marks in-flight and later keep-alive responses Connection: close", () => {
    const server = fakeServer();
    const shutdown = createShutdown({ server, closeDb: async () => {}, exit: vi.fn(), log: () => {} });
    const pending = fakeRes();
    const streaming = fakeRes(true); // headers already on the wire
    const finished = fakeRes();
    server.emit("request", {}, pending);
    server.emit("request", {}, streaming);
    server.emit("request", {}, finished);
    finished.emit("close");

    shutdown("SIGTERM");
    expect(pending.setHeader).toHaveBeenCalledWith("connection", "close");
    expect(streaming.setHeader).not.toHaveBeenCalled();
    expect(finished.setHeader).not.toHaveBeenCalled();

    // A request on a still-open keep-alive socket after the signal.
    const late = fakeRes();
    server.emit("request", {}, late);
    expect(late.setHeader).toHaveBeenCalledWith("connection", "close");
  });

  it("sweeps idle connections until the server has closed", () => {
    vi.useFakeTimers();
    const server = fakeServer();
    createShutdown({ server, closeDb: async () => {}, exit: vi.fn(), log: () => {} })("SIGTERM");
    expect(server.closeIdleConnections).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(300);
    expect(server.closeIdleConnections).toHaveBeenCalledTimes(4);
    server.drained();
    vi.advanceTimersByTime(1000);
    expect(server.closeIdleConnections).toHaveBeenCalledTimes(4);
  });

  it("exits 1 after the timeout when a request never finishes", () => {
    vi.useFakeTimers();
    const server = fakeServer();
    const exit = vi.fn();
    createShutdown({ server, closeDb: async () => {}, exit, timeoutMs: 1000, log: () => {} })(
      "SIGTERM",
    );
    vi.advanceTimersByTime(999);
    expect(exit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("logs the forced exit as an error, not an info line", () => {
    vi.useFakeTimers();
    const log = vi.fn();
    createShutdown({ server: fakeServer(), closeDb: async () => {}, exit: vi.fn(), timeoutMs: 10, log })(
      "SIGTERM",
    );
    vi.advanceTimersByTime(10);
    const [msg, err] = log.mock.calls.at(-1)!;
    expect(msg).toMatch(/timed out/);
    expect(err).toBeInstanceOf(Error);
  });
});

// The real thing: @hono/node-server + node:http, with a request in flight when
// SIGTERM arrives. The client uses a keep-alive agent, like a browser or the
// Cloud Run front end — the case a bare server.close() takes 5+ s to finish.
function get(port: number, path: string, agent?: http.Agent) {
  return new Promise<{ status: number; body: string; connection?: string }>((resolve, reject) => {
    http
      .get({ host: "127.0.0.1", port, path, agent }, (res) => {
        let body = "";
        res.on("data", (d) => (body += d));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body, connection: res.headers.connection }),
        );
      })
      .on("error", reject);
  });
}

async function scenario(slow: (c: Context, gate: Promise<void>, entered: () => void) => Response | Promise<Response>) {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let entered!: () => void;
  const inHandler = new Promise<void>((r) => (entered = r));

  const app = new Hono();
  app.get("/slow", (c) => slow(c, gate, entered));
  app.get("/fast", (c) => c.text("ok"));
  const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
  // Same order as index.ts: wired up as soon as the server exists.
  const events: string[] = [];
  let exit!: (code: number) => void;
  const exitCode = new Promise<number>((r) => (exit = r));
  const shutdown = createShutdown({
    server,
    closeDb: async () => {
      events.push("closeDb");
    },
    exit,
    timeoutMs: 5000,
    log: () => {},
  });
  // Server side: the response is fully written. This, not the client's view,
  // is what the DB must outlive.
  server.on("request", (_req, res) => res.on("finish", () => events.push("sent")));
  await new Promise<void>((r) => server.once("listening", () => r()));
  const { port } = server.address() as AddressInfo;

  const agent = new http.Agent({ keepAlive: true });
  // An idle keep-alive socket left over from an earlier request.
  expect((await get(port, "/fast", agent)).body).toBe("ok");

  events.length = 0; // drop the warm-up request's "sent"
  const inflight = get(port, "/slow", agent);
  await inHandler;

  const t0 = Date.now();
  shutdown("SIGTERM");
  // New connections are refused while the old request is still running.
  await expect(get(port, "/fast")).rejects.toMatchObject({ code: "ECONNREFUSED" });
  expect(events).toEqual([]);

  release();
  const res = await inflight;
  const code = await exitCode;
  const elapsed = Date.now() - t0;
  agent.destroy();
  return { res, code, elapsed, events };
}

describe("graceful shutdown on a real server", () => {
  it("finishes the in-flight request, refuses new ones, then closes the DB", async () => {
    const { res, code, elapsed, events } = await scenario(async (c, gate, entered) => {
      entered();
      await gate;
      return c.text("done");
    });
    expect(res).toMatchObject({ status: 200, body: "done", connection: "close" });
    expect(code).toBe(0);
    expect(events).toEqual(["sent", "closeDb"]);
    // Drained, not left idling on keep-alive until the 5 s timeout.
    expect(elapsed).toBeLessThan(1000);
  });

  it("drains a streamed response whose headers went out before the signal", async () => {
    const { res, code, elapsed, events } = await scenario((c, gate, entered) => {
      const body = new ReadableStream<string>({
        async start(ctrl) {
          ctrl.enqueue("part1 ");
          entered();
          await gate;
          ctrl.enqueue("part2");
          ctrl.close();
        },
      });
      return c.body(body.pipeThrough(new TextEncoderStream()));
    });
    expect(res).toMatchObject({ status: 200, body: "part1 part2", connection: "keep-alive" });
    expect(code).toBe(0);
    expect(events).toEqual(["sent", "closeDb"]);
    expect(elapsed).toBeLessThan(1000);
  });
});
