/**
 * Hand-rolled HTTP transport behind every LLM request: a fetch-shaped
 * `Response` over Node's `http`/`https`/`http2` clients, with TLS ALPN
 * probing and pooled multiplexed HTTP/2 sessions (`h2c` is unsupported).
 *
 * Error contract: any failure before response headers arrive becomes
 * `TypeError("fetch failed")` with the cause attached, except aborts,
 * which pass through untouched; once `llmFetch` resolves, failures
 * surface while reading the body.
 */
import type { TLSSocket } from "node:tls";

import * as http from "node:http";
import * as http2 from "node:http2";
import * as https from "node:https";
import { Readable } from "node:stream";
import * as tls from "node:tls";

import {
  createError,
  errlog,
  isNodeError,
  registerShutdownHook,
} from "../core/index.ts";
import { type BackendStrategy, type INetworkContext } from "../types/index.ts";

export function isConnectionResetError(err: unknown): boolean {
  if (err instanceof Error) {
    const code = isNodeError(err) ? err.code : undefined;
    const cause = err.cause;
    const causeCode = isNodeError(cause) ? cause.code : undefined;
    const causeMessage = cause instanceof Error ? cause.message : "";
    const message = err.message;

    const finalCode = code || causeCode;

    return (
      finalCode === "ECONNRESET" ||
      finalCode === "EPIPE" ||
      finalCode === "ECONNREFUSED" ||
      message.includes("socket hang up") ||
      causeMessage.includes("socket hang up") ||
      message.includes("connection reset") ||
      causeMessage.includes("connection reset")
    );
  }
  return false;
}

/**
 * Builds HTTP/2 request pseudo-headers and drops connection-specific headers
 * that RFC 9113 forbids on HTTP/2 streams.
 */
export function buildH2Headers(
  parsedUrl: URL,
  method: string,
  headers: Record<string, string>,
): Record<string, string> {
  const h2Headers: Record<string, string> = {
    ":method": method,
    ":path": parsedUrl.pathname + parsedUrl.search,
    ":scheme": parsedUrl.protocol.replace(":", ""),
    ":authority": parsedUrl.host,
  };

  for (const [key, val] of Object.entries(headers)) {
    const lowerKey = key.toLowerCase();
    if (
      lowerKey === "connection" ||
      lowerKey === "keep-alive" ||
      lowerKey === "proxy-connection" ||
      lowerKey === "transfer-encoding" ||
      lowerKey === "upgrade"
    ) {
      continue;
    }
    h2Headers[lowerKey] = val;
  }

  return h2Headers;
}

/**
 * Parses the HTTP/2 `:status` pseudo-header, falling back to `200` when absent
 * or unparseable.
 */
export function parseH2Status(statusVal: unknown): number {
  if (typeof statusVal === "number" && Number.isFinite(statusVal)) {
    return statusVal;
  }
  if (typeof statusVal === "string") {
    const parsed = parseInt(statusVal, 10);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return 200;
}

/**
 * Minimal `Response` facade over a Node response stream, exposing only what
 * the LLM layer touches (`ok`, `status`, `headers.get`, `text`, `json`,
 * `body`). The underlying stream is single-use, so `text()` and `body` are
 * alternatives, and a second `text()` call returns the empty string.
 */
class WebResponseAdapter {
  public static fromNodeStream(
    stream: Readable | http2.ClientHttp2Stream,
    statusCode: number,
    headersGetter: (name: string) => string | null,
  ): Response {
    const pseudoResponse = {
      ok: statusCode >= 200 && statusCode < 300,
      status: statusCode,
      headers: {
        get: headersGetter,
      },
      text: async () => {
        const chunks: Buffer[] = [];
        try {
          for await (const chunk of stream) {
            chunks.push(chunk as Buffer);
          }
        } catch (err) {
          // Wrap network errors exactly how Undici does
          const typeErr = new TypeError("fetch failed");
          typeErr.cause = err;
          throw typeErr;
        }
        return Buffer.concat(chunks).toString("utf-8");
      },
      json: async () => {
        const txt = await pseudoResponse.text();
        return JSON.parse(txt);
      },
      body: {
        getReader: () =>
          Readable.toWeb(stream as unknown as Readable).getReader(),
      },
    };

    return pseudoResponse as unknown as Response;
  }
}

/**
 * Per-job transport state: keep-alive agents, the HTTP/2 session pool, and
 * the per-authority ALPN cache. Create one per job and share it across that
 * job's requests.
 *
 * `shutdown()` is graceful - GOAWAY/TCP FIN with a one-second drain cap -
 * and then destroys the context; `destroy()` is the immediate, terminal
 * alternative. Both are idempotent, and `llmFetch` rejects any request made
 * after destruction.
 */
export class NetworkContext implements INetworkContext {
  public readonly httpAgent: http.Agent;
  public readonly httpsAgent: https.Agent;
  public readonly h2Sessions = new Map<string, http2.ClientHttp2Session>();
  public readonly h2IdleTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  public readonly h2ActiveRequests = new Map<string, number>();
  public readonly protocolCache = new Map<string, "h2" | "http/1.1">();
  public readonly pendingProbes = new Map<string, Promise<"h2" | "http/1.1">>();
  public readonly activeProbeSockets = new Set<TLSSocket>();
  public readonly probeSafetyTimers = new Set<ReturnType<typeof setTimeout>>();
  public readonly establishedSockets = new Map<string, TLSSocket>();
  private destroyed = false;

  constructor() {
    this.httpAgent = new http.Agent({
      keepAlive: true,
      timeout: 15000,
      keepAliveMsecs: 1000,
    });
    this.httpsAgent = new https.Agent({
      keepAlive: true,
      timeout: 15000,
      keepAliveMsecs: 1000,
    });
  }

  /**
   * Convenience scope: creates a context, runs `fn`, and shuts it down even
   * when `fn` throws. Only tests use it; production callers own the context
   * for the whole job so pooled connections survive between requests.
   */
  public static async run<T>(
    fn: (ctx: NetworkContext) => Promise<T>,
  ): Promise<T> {
    const ctx = new NetworkContext();
    try {
      return await fn(ctx);
    } finally {
      await ctx.shutdown();
    }
  }

  /**
   * Forgets every cached fact about `authority` so the next request probes
   * and reconnects: protocol, pending probe, socket, session, and idle
   * timer. Live connections are destroyed without waiting, so requests
   * still using them fail.
   */
  public evictHost(authority: string): void {
    this.protocolCache.delete(authority);
    this.pendingProbes.delete(authority);

    const socket = this.establishedSockets.get(authority);
    if (socket) {
      if (!socket.destroyed) socket.destroy();
      this.establishedSockets.delete(authority);
    }

    const session = this.h2Sessions.get(authority);
    if (session) {
      if (!session.destroyed) session.destroy();
      this.h2Sessions.delete(authority);
    }

    const timer = this.h2IdleTimers.get(authority);
    if (timer) {
      clearTimeout(timer);
      this.h2IdleTimers.delete(authority);
    }
    this.h2ActiveRequests.delete(authority);
  }

  public async shutdown(): Promise<void> {
    if (this.destroyed) return;

    const promises: Promise<void>[] = [];

    // Gracefully shut down HTTP/2 sessions (sends GOAWAY frame)
    for (const [authority, session] of this.h2Sessions.entries()) {
      if (!session.destroyed && !session.closed) {
        promises.push(
          new Promise<void>((resolve) => {
            session.close(resolve);
          }),
        );
      }
      this.h2Sessions.delete(authority);
      const timer = this.h2IdleTimers.get(authority);
      if (timer) {
        clearTimeout(timer);
        this.h2IdleTimers.delete(authority);
      }
    }

    // Gracefully end established TCP/TLS sockets (sends TCP FIN)
    for (const [authority, socket] of this.establishedSockets.entries()) {
      if (!socket.destroyed) {
        socket.end();
      }
      this.establishedSockets.delete(authority);
    }

    // Clean up probe-safety timers
    for (const timer of this.probeSafetyTimers) {
      clearTimeout(timer);
    }
    this.probeSafetyTimers.clear();

    // End active probe sockets cleanly
    for (const socket of this.activeProbeSockets) {
      if (!socket.destroyed) socket.end();
    }
    this.activeProbeSockets.clear();

    // Await graceful drainage with a hard 1-second timeout
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<void>((resolve) => {
      timeoutId = setTimeout(resolve, 1000);
    });

    await Promise.race([Promise.allSettled(promises), timeoutPromise]);

    // Explicitly clear the fallback timer if we resolved early
    if (timeoutId) clearTimeout(timeoutId);

    this.destroy();
  }

  public destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;

    this.httpAgent.destroy();
    this.httpsAgent.destroy();

    for (const timer of this.h2IdleTimers.values()) {
      clearTimeout(timer);
    }
    this.h2IdleTimers.clear();

    for (const timer of this.probeSafetyTimers) {
      clearTimeout(timer);
    }
    this.probeSafetyTimers.clear();

    for (const socket of this.activeProbeSockets) {
      socket.destroy();
    }
    this.activeProbeSockets.clear();

    for (const socket of this.establishedSockets.values()) {
      socket.destroy();
    }
    this.establishedSockets.clear();

    for (const session of this.h2Sessions.values()) {
      if (!session.destroyed) session.destroy();
    }
    this.h2Sessions.clear();
    this.h2ActiveRequests.clear();
    this.protocolCache.clear();
    this.pendingProbes.clear();
  }

  public isDestroyed(): boolean {
    return this.destroyed;
  }
}

// Lazy-initialized fallback context for one-off utility calls outside of jobs
let globalFallbackContext: NetworkContext | null = null;
/** Returns the shared context used when `llmFetch` is called without one. */
export function getGlobalFallbackContext(): NetworkContext {
  if (!globalFallbackContext) {
    globalFallbackContext = new NetworkContext();
    registerShutdownHook(destroyFallbackGlobalContext);
  }
  return globalFallbackContext;
}

/** Destroys and forgets the fallback context; safe to call repeatedly. */
export function destroyFallbackGlobalContext(): void {
  if (globalFallbackContext) {
    globalFallbackContext.destroy();
    globalFallbackContext = null;
  }
}

/**
 * Decides HTTP/1.1 vs HTTP/2 for an authority with one TLS ALPN handshake.
 *
 * The answer is cached for the context's lifetime and concurrent first calls
 * share one probe, so the first answer wins permanently: an `allowH2: false`
 * or plain-http request caches `http/1.1` for later calls on that authority
 * too. On HTTP/2 the probed socket is kept for reuse and destroyed after
 * 500ms unless `getOrCreateH2Session` claims it.
 */
function probeProtocol(
  parsedUrl: URL,
  ctx: INetworkContext,
  options?: { allowH2?: boolean },
): Promise<"h2" | "http/1.1"> {
  const authority = parsedUrl.host;

  if (ctx.protocolCache.has(authority)) {
    return Promise.resolve(ctx.protocolCache.get(authority)!);
  }

  if (ctx.pendingProbes.has(authority)) {
    return ctx.pendingProbes.get(authority)!;
  }

  const allowH2 = options?.allowH2 ?? true;
  if (!allowH2) {
    ctx.protocolCache.set(authority, "http/1.1");
    return Promise.resolve("http/1.1");
  }

  if (parsedUrl.protocol !== "https:") {
    ctx.protocolCache.set(authority, "http/1.1");
    return Promise.resolve("http/1.1");
  }

  // Prevent opening untracked sockets or performing redundant TLS handshakes on a destroyed context.
  if (ctx.isDestroyed()) {
    return Promise.resolve("http/1.1");
  }

  const promise = new Promise<"h2" | "http/1.1">((resolve) => {
    const [host, portStr] = authority.split(":");
    const port = portStr ? parseInt(portStr, 10) : 443;

    const socket = tls.connect({
      host,
      port,
      servername: host,
      ALPNProtocols: ["h2", "http/1.1"],
    });

    ctx.activeProbeSockets.add(socket);

    let resolved = false;

    function finish(result: "h2" | "http/1.1", socketToKeep?: TLSSocket) {
      clearTimeout(connectionTimeoutTimer);
      ctx.activeProbeSockets.delete(socket);

      if (resolved) return;
      resolved = true;

      if (socketToKeep && !ctx.isDestroyed()) {
        // Cache the socket for immediate reuse
        const estSockets = ctx.establishedSockets;
        estSockets.set(authority, socketToKeep);

        const safetyTimer = setTimeout(() => {
          ctx.probeSafetyTimers.delete(safetyTimer);
          const currentCached = estSockets.get(authority);
          if (currentCached === socketToKeep) {
            estSockets.delete(authority);
            socketToKeep.destroy();
          }
        }, 500);

        ctx.probeSafetyTimers.add(safetyTimer);

        if (typeof safetyTimer.unref === "function") {
          safetyTimer.unref();
        }
      } else {
        socket.destroy();
      }
      resolve(result);
    }

    const connectionTimeoutTimer = setTimeout(() => {
      finish("http/1.1");
    }, 5000);

    if (typeof connectionTimeoutTimer.unref === "function") {
      connectionTimeoutTimer.unref();
    }

    socket.setTimeout(5000);

    socket.once("secureConnect", () => {
      const negotiated = socket.alpnProtocol === "h2" ? "h2" : "http/1.1";

      if (negotiated === "h2") {
        finish("h2", socket);
      } else {
        finish("http/1.1");
      }
    });

    socket.once("error", () => finish("http/1.1"));
    socket.once("timeout", () => finish("http/1.1"));
    socket.once("close", () => finish("http/1.1"));
  });

  ctx.pendingProbes.set(authority, promise);

  promise.then((proto) => {
    if (ctx.isDestroyed()) return;
    ctx.protocolCache.set(authority, proto);
    ctx.pendingProbes.delete(authority);
  });

  return promise;
}

/**
 * Per-authority multiplexed session, kept unref'd until a request refs it.
 * `goaway`/`close` evict the entry so the next request dials again.
 */
function getOrCreateH2Session(
  authority: string,
  protocol: string,
  ctx: INetworkContext,
): http2.ClientHttp2Session {
  let session = ctx.h2Sessions.get(authority);
  if (!session || session.destroyed || session.closed) {
    const existingSocket = ctx.establishedSockets?.get(authority);
    if (existingSocket) {
      ctx.establishedSockets.delete(authority);
      session = http2.connect(`${protocol}//${authority}`, {
        createConnection: () => existingSocket,
      });
    } else {
      session = http2.connect(`${protocol}//${authority}`);
    }

    // Default to unreferenced; ref-state is toggled on-demand during requests
    session.unref();

    const activeSession = session;
    session.on("error", () => activeSession.destroy());
    session.on("goaway", () => {
      ctx.h2Sessions.delete(authority);
    });
    session.on("close", () => {
      ctx.h2Sessions.delete(authority);
      const timer = ctx.h2IdleTimers.get(authority);
      if (timer) {
        clearTimeout(timer);
        ctx.h2IdleTimers.delete(authority);
      }
    });
    ctx.h2Sessions.set(authority, session);
  }
  return session;
}

/**
 * One HTTP/2 request. The engine promise resolves on response headers, never
 * on body completion; `isResolved` then suppresses late stream errors so they
 * surface from the body reader instead. Non-abort pre-header failures evict
 * the host and reject with `TypeError("fetch failed")`. Connection-specific
 * headers are dropped because HTTP/2 forbids them.
 */
class Http2ClientEngine {
  private readonly ctx: INetworkContext;

  constructor(ctx: INetworkContext) {
    this.ctx = ctx;
  }

  public execute(
    parsedUrl: URL,
    method: string,
    headers: Record<string, string>,
    bodyPayload: Buffer | undefined,
    signal: AbortSignal | undefined,
  ): Promise<Response> {
    const authority = parsedUrl.host;
    const protocol = parsedUrl.protocol;

    return new Promise<Response>((resolve, reject) => {
      let session: http2.ClientHttp2Session;
      let isResolved = false;

      const handleH2Error = (err: unknown) => {
        if (isResolved) return;
        isResolved = true;
        this.ctx.evictHost(authority);
        const typeErr = new TypeError("fetch failed");
        typeErr.cause = err;
        reject(typeErr);
      };

      try {
        session = getOrCreateH2Session(authority, protocol, this.ctx);
      } catch (err) {
        handleH2Error(err);
        return;
      }

      const activeCount = this.ctx.h2ActiveRequests.get(authority) || 0;
      this.ctx.h2ActiveRequests.set(authority, activeCount + 1);
      session.ref();

      const idleTimer = this.ctx.h2IdleTimers.get(authority);
      if (idleTimer) {
        clearTimeout(idleTimer);
        this.ctx.h2IdleTimers.delete(authority);
      }

      const h2Headers = buildH2Headers(parsedUrl, method, headers);

      const decrementAndCleanup = () => {
        const currentCount = this.ctx.h2ActiveRequests.get(authority) || 0;
        const nextCount = Math.max(0, currentCount - 1);

        if (nextCount === 0) {
          this.ctx.h2ActiveRequests.delete(authority);
          const activeSession = this.ctx.h2Sessions.get(authority);
          if (activeSession) {
            activeSession.unref();
          }

          const cleanupTimer = setTimeout(() => {
            const activeSessionToClose = this.ctx.h2Sessions.get(authority);
            if (activeSessionToClose) {
              activeSessionToClose.close();
              this.ctx.h2Sessions.delete(authority);
            }
            this.ctx.h2IdleTimers.delete(authority);
          }, 5000);

          cleanupTimer.unref();
          this.ctx.h2IdleTimers.set(authority, cleanupTimer);
        } else {
          this.ctx.h2ActiveRequests.set(authority, nextCount);
        }
      };

      let stream: http2.ClientHttp2Stream;
      try {
        stream = session.request(h2Headers, { endStream: !bodyPayload });
      } catch (err) {
        decrementAndCleanup();
        handleH2Error(err);
        return;
      }

      stream.once("close", decrementAndCleanup);

      if (signal) {
        if (signal.aborted) {
          stream.destroy();
          isResolved = true;
          return reject(signal.reason);
        }
        const onAbort = () => {
          stream.destroy();
          if (!isResolved) {
            isResolved = true;
            reject(signal.reason);
          }
        };
        signal.addEventListener("abort", onAbort);
        stream.once("close", () => {
          signal.removeEventListener("abort", onAbort);
        });
      }

      // Resolving the promise on 'response' headers transitions the lifecycle out of the
      // pre-response phase, preventing any subsequent stream/body errors from rejecting the engine promise.
      stream.on("response", (headersResponse) => {
        if (isResolved) return;
        isResolved = true;

        const statusCode = parseH2Status(headersResponse[":status"]);

        const response = WebResponseAdapter.fromNodeStream(
          stream,
          statusCode,
          (name: string): string | null => {
            const val = headersResponse[name.toLowerCase()];
            if (Array.isArray(val)) return val.join(", ");
            if (typeof val === "string") return val;
            if (typeof val === "number") return String(val);
            return null;
          },
        );

        resolve(response);
      });

      stream.on("error", (err) => {
        if (isResolved) return;
        // Don't wrap AbortErrors, pass them directly so signal cancellation works
        if (err.name === "AbortError" || signal?.aborted) {
          isResolved = true;
          return reject(err);
        }
        handleH2Error(err);
      });

      if (bodyPayload) {
        try {
          stream.end(bodyPayload);
        } catch (err) {
          stream.destroy();
          handleH2Error(err);
        }
      }
    });
  }
}

/**
 * One HTTP/1.1 request via `http`/`https` and the context's keep-alive agent.
 * Aborts reject with Node's `AbortError` whose `cause` is the signal reason
 * (the HTTP/2 engine rejects the reason itself); every other request error is
 * wrapped like the HTTP/2 engine.
 */
class Http1ClientEngine {
  private readonly ctx: INetworkContext;

  constructor(ctx: INetworkContext) {
    this.ctx = ctx;
  }

  public execute(
    parsedUrl: URL,
    method: string,
    headers: Record<string, string>,
    bodyPayload: Buffer | undefined,
    signal: AbortSignal | undefined,
  ): Promise<Response> {
    const isHttp = parsedUrl.protocol === "http:";
    const reqModule = isHttp ? http : https;

    return new Promise<Response>((resolve, reject) => {
      const req = reqModule.request(
        parsedUrl,
        {
          method,
          headers,
          signal,
          agent: isHttp ? this.ctx.httpAgent : this.ctx.httpsAgent,
        },
        (res) => {
          const response = WebResponseAdapter.fromNodeStream(
            res,
            res.statusCode || 500,
            (name: string): string | null => {
              const val = res.headers[name.toLowerCase()];
              if (Array.isArray(val)) return val.join(", ");
              if (typeof val === "string") return val;
              return null;
            },
          );
          resolve(response);
        },
      );

      req.on("error", (err) => {
        // Don't wrap AbortErrors, pass them directly so signal cancellation works
        if (err.name === "AbortError") {
          return reject(err);
        }

        const typeErr = new TypeError("fetch failed");
        typeErr.cause = err;
        reject(typeErr);
      });

      if (bodyPayload) {
        req.write(bodyPayload);
      }

      req.end();
    });
  }
}

/**
 * The single network seam for LLM traffic (tests spy on it). Sends
 * `options.body` as-is with a `Content-Length`, and resolves with a
 * fetch-shaped response as soon as headers arrive, so callers read the body
 * themselves.
 *
 * Pre-response failures are retried once, transparently, when they look like
 * connection resets or the connection had already negotiated HTTP/2, and when
 * `disableTransparentRetry` is unset (`LLM` sets it for non-streaming calls).
 * The retry evicts the host and re-enters with `_attempt` incremented, so it
 * happens at most once. Aborts, a destroyed context, and post-header failures
 * are never retried.
 */
export async function llmFetch(
  url: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
    networkContext?: INetworkContext;
    disableTransparentRetry?: boolean;
    _attempt?: number; // Internal tracking to prevent infinite retry loops
    allowH2?: boolean;
  },
): Promise<Response> {
  const attempt = options._attempt ?? 0;
  const parsedUrl = new URL(url);
  const ctx = options.networkContext || getGlobalFallbackContext();

  if (ctx.isDestroyed()) {
    const typeErr = new TypeError("fetch failed");
    typeErr.cause = new Error("NetworkContext is destroyed");
    return Promise.reject(typeErr);
  }

  const mergedHeaders = { ...options.headers };
  let bodyPayload: Buffer | undefined;

  if (options.body) {
    bodyPayload = Buffer.from(options.body, "utf-8");
    mergedHeaders["Content-Length"] = bodyPayload.length.toString();
  }

  const method = options.method || "POST";
  let negotiatedProtocol: "h2" | "http/1.1" | undefined;

  // Any error thrown inside this block represents a pre-response failure (e.g., connection reset,
  // negotiation timeout, or H2 stream error prior to header receipt). The engine promises
  // resolve immediately upon receiving headers; post-header failures will occur during body consumption.
  try {
    negotiatedProtocol = await probeProtocol(parsedUrl, ctx, {
      allowH2: options.allowH2,
    });

    if (negotiatedProtocol === "h2") {
      const h2Engine = new Http2ClientEngine(ctx);
      return await h2Engine.execute(
        parsedUrl,
        method,
        mergedHeaders,
        bodyPayload,
        options.signal,
      );
    } else {
      const h1Engine = new Http1ClientEngine(ctx);
      return await h1Engine.execute(
        parsedUrl,
        method,
        mergedHeaders,
        bodyPayload,
        options.signal,
      );
    }
  } catch (err) {
    const isAborted =
      options.signal?.aborted ||
      (err instanceof Error && err.name === "AbortError") ||
      (err instanceof Error && err.message.includes("aborted"));

    if (!options.disableTransparentRetry && !isAborted && attempt < 1) {
      const isRetryable =
        negotiatedProtocol === "h2" || isConnectionResetError(err);

      if (isRetryable) {
        ctx.evictHost(parsedUrl.host);
        if (process.env["DEBUG"] || process.env["VERBOSE"]) {
          errlog(
            { level: "warn" },
            `Transient network disconnect on initial ${negotiatedProtocol ?? "unknown"} connection to host: ${parsedUrl.host}. Safe retry triggered.`,
          );
        }
        return llmFetch(url, { ...options, _attempt: attempt + 1 });
      }
    }

    throw err;
  }
}
/**
 * Owns the `AbortController` for one request attempt. The hard timer bounds
 * the whole request and is armed once; the idle timer is re-armed on every
 * read. Both abort the signal with an `Error` whose `name` is `"AbortError"`,
 * whose message is the caller's localized reason, and whose `code` is
 * `TIMEOUT_ERROR`; `abort()` forwards an external cancellation reason, and
 * re-arming a timer replaces the previous one.
 *
 * The code is what tells a timer from a user cancel (`ABORT_ERR`), both in
 * `LLM.makeRequest` before headers and in the read loop after them, so a
 * mid-body timeout reaches callers as a retryable timeout instead of a
 * cancellation. `clearTimers()` only cancels pending timers - it does not
 * abort - and callers clear in `finally`.
 */
export class StreamController {
  private hardTimeoutId: ReturnType<typeof setTimeout> | null = null;
  private idleTimeoutId: ReturnType<typeof setTimeout> | null = null;
  private abortController: AbortController;

  public constructor() {
    this.abortController = new AbortController();
  }

  public startHardTimer(reason: string, timeoutMs: number) {
    if (this.hardTimeoutId) clearTimeout(this.hardTimeoutId);
    const abortError = createError(reason, {
      code: "TIMEOUT_ERROR",
      immediateExitCode: false,
    });
    abortError.name = "AbortError";
    this.hardTimeoutId = setTimeout(() => {
      this.abortController.abort(abortError);
    }, timeoutMs);
  }

  public resetIdleTimer(reason: string, timeoutMs: number) {
    if (this.idleTimeoutId) clearTimeout(this.idleTimeoutId);
    const abortError = createError(reason, {
      code: "TIMEOUT_ERROR",
      immediateExitCode: false,
    });
    abortError.name = "AbortError";
    this.idleTimeoutId = setTimeout(() => {
      this.abortController.abort(abortError);
    }, timeoutMs);
  }

  public clearTimers() {
    if (this.hardTimeoutId) {
      clearTimeout(this.hardTimeoutId);
      this.hardTimeoutId = null;
    }
    if (this.idleTimeoutId) {
      clearTimeout(this.idleTimeoutId);
      this.idleTimeoutId = null;
    }
  }

  public abort(reason?: unknown) {
    this.abortController.abort(reason);
  }

  public get signal() {
    return this.abortController.signal;
  }
}
/**
 * Option bag for `LLM.makeRequest`. `overrideUrl` replaces the instance base
 * URL for this call, and `strategy` overrides the instance strategy for one
 * call.
 */
export interface MakeRequestOptions {
  overrideUrl?: string;
  method?: string;
  isStreaming?: boolean;
  extraHeaders?: Record<string, string>;
  allowH2?: boolean;
  strategy?: BackendStrategy;
}
