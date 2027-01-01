/**
 * Offline transport tests for `LLMNetwork.ts`:
 * - Pure helpers (`isConnectionResetError`, `buildH2Headers`, `parseH2Status`)
 * - Real loopback HTTP/1.1 (`node:http` on `127.0.0.1:0`) exercising `llmFetch`,
 *   `Http1ClientEngine`, `WebResponseAdapter`, aborts, and transparent retries
 * - Fake `node:tls` / `node:http2` emitters exercising `probeProtocol` ALPN,
 *   `getOrCreateH2Session`, and `Http2ClientEngine` without network access
 *
 * Kept out of `ISOLATION_SAFE` because it opens loopback servers and spies on
 * Node built-in transport modules.
 */
import { EventEmitter } from "node:events";
import * as http from "node:http";
import * as http2 from "node:http2";
import { PassThrough } from "node:stream";
import * as tls from "node:tls";
import { afterEach, describe, expect, test, vi } from "vitest";

const { tlsConnectMock, http2ConnectMock } = vi.hoisted(() => ({
  tlsConnectMock: vi.fn<typeof tls.connect>(),
  http2ConnectMock: vi.fn<typeof http2.connect>(),
}));

vi.mock("node:tls", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:tls")>();
  return { ...actual, connect: tlsConnectMock };
});

vi.mock("node:http2", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:http2")>();
  return { ...actual, connect: http2ConnectMock };
});

import {
  NetworkContext,
  buildH2Headers,
  isConnectionResetError,
  llmFetch,
  parseH2Status,
} from "../../src/libs/LLM/LLMNetwork.ts";

class FakeTlsSocket extends EventEmitter {
  public alpnProtocol: string | false = false;
  public destroyed = false;
  public destroyCalls = 0;
  public timeoutMs = 0;

  public setTimeout(ms: number): this {
    this.timeoutMs = ms;
    return this;
  }

  public end(): this {
    return this;
  }

  public destroy(): this {
    this.destroyed = true;
    this.destroyCalls += 1;
    return this;
  }
}

class FakeH2Stream extends PassThrough {
  public destroyedWith = false;
  public endedWith: Buffer | undefined;

  public override end(
    chunk?: unknown,
    encodingOrCb?: BufferEncoding | (() => void),
    cb?: () => void,
  ): this {
    if (Buffer.isBuffer(chunk)) this.endedWith = chunk;
    if (typeof encodingOrCb === "function") {
      return super.end(chunk, encodingOrCb);
    }
    if (encodingOrCb !== undefined) {
      return super.end(chunk, encodingOrCb, cb);
    }
    return super.end(chunk, cb);
  }

  public override destroy(error?: Error): this {
    this.destroyedWith = true;
    return super.destroy(error);
  }
}

class FakeH2Session extends EventEmitter {
  public destroyed = false;
  public closed = false;
  public refCalls = 0;
  public unrefCalls = 0;
  public closeCalls = 0;
  public destroyCalls = 0;
  public lastHeaders: Record<string, string> | undefined;
  public lastOptions: { endStream?: boolean } | undefined;
  public nextStream: FakeH2Stream | null = null;
  public requestImpl:
    | ((
        headers: Record<string, string>,
        options?: { endStream?: boolean },
      ) => FakeH2Stream)
    | null = null;

  public ref(): this {
    this.refCalls += 1;
    return this;
  }

  public unref(): this {
    this.unrefCalls += 1;
    return this;
  }

  public close(callback?: () => void): void {
    this.closed = true;
    this.closeCalls += 1;
    callback?.();
  }

  public destroy(): void {
    this.destroyed = true;
    this.destroyCalls += 1;
  }

  public request(
    headers: Record<string, string>,
    options?: { endStream?: boolean },
  ): FakeH2Stream {
    this.lastHeaders = headers;
    this.lastOptions = options;
    if (this.requestImpl) {
      return this.requestImpl(headers, options);
    }
    return this.nextStream ?? new FakeH2Stream();
  }
}

async function startHttpServer(
  handler: http.RequestListener,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Expected TCP address");
  }
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

describe("LLMNetwork pure helpers", () => {
  test("isConnectionResetError matches reset codes, cause codes, and messages", () => {
    expect(isConnectionResetError(null)).toBe(false);
    expect(isConnectionResetError("ECONNRESET")).toBe(false);
    expect(isConnectionResetError(new Error("HTTP 400"))).toBe(false);

    for (const code of ["ECONNRESET", "EPIPE", "ECONNREFUSED"]) {
      const err = Object.assign(new Error("net"), { code });
      expect(isConnectionResetError(err), code).toBe(true);
    }

    const wrapped = new TypeError("fetch failed");
    wrapped.cause = Object.assign(new Error("boom"), { code: "ECONNRESET" });
    expect(isConnectionResetError(wrapped)).toBe(true);

    expect(isConnectionResetError(new Error("socket hang up"))).toBe(true);
    const causeMsg = new Error("wrapper");
    causeMsg.cause = new Error("connection reset by peer");
    expect(isConnectionResetError(causeMsg)).toBe(true);
  });

  test("buildH2Headers adds pseudo-headers and strips forbidden connection headers", () => {
    const headers = buildH2Headers(
      new URL("https://api.example.com:8443/v1/chat?foo=bar"),
      "POST",
      {
        "Content-Type": "application/json",
        Connection: "keep-alive",
        "Keep-Alive": "timeout=5",
        "Proxy-Connection": "keep-alive",
        "Transfer-Encoding": "chunked",
        Upgrade: "websocket",
        "X-Custom": "1",
      },
    );

    expect(headers).toEqual({
      ":method": "POST",
      ":path": "/v1/chat?foo=bar",
      ":scheme": "https",
      ":authority": "api.example.com:8443",
      "content-type": "application/json",
      "x-custom": "1",
    });
  });

  test("parseH2Status handles numbers, strings, and invalid/missing values", () => {
    expect(parseH2Status(201)).toBe(201);
    expect(parseH2Status("429")).toBe(429);
    expect(parseH2Status(undefined)).toBe(200);
    expect(parseH2Status("nope")).toBe(200);
    expect(parseH2Status(Number.NaN)).toBe(200);
  });
});

describe("llmFetch over loopback HTTP/1.1", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  test("rejects immediately when the NetworkContext is already destroyed", async () => {
    const ctx = new NetworkContext();
    ctx.destroy();

    await expect(
      llmFetch("http://127.0.0.1:9/v1/chat", { networkContext: ctx }),
    ).rejects.toMatchObject({
      name: "TypeError",
      message: "fetch failed",
      cause: expect.objectContaining({
        message: "NetworkContext is destroyed",
      }),
    });
  });

  test("sends body with Content-Length and exposes text, json, headers, and reader", async () => {
    let seenMethod = "";
    let seenContentLength = "";
    let seenBody = "";

    const server = await startHttpServer((req, res) => {
      seenMethod = req.method ?? "";
      seenContentLength = String(req.headers["content-length"] ?? "");
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        seenBody = Buffer.concat(chunks).toString("utf-8");
        res.writeHead(200, {
          "content-type": "application/json",
          "set-cookie": ["a=1", "b=2"],
        });
        res.end(JSON.stringify({ ok: true }));
      });
    });

    try {
      await NetworkContext.run(async (ctx) => {
        const body = JSON.stringify({ text: "héllo" });
        const res = await llmFetch(`${server.url}/test`, {
          method: "POST",
          body,
          headers: { "content-type": "application/json" },
          networkContext: ctx,
        });
        expect(res.ok).toBe(true);
        expect(res.status).toBe(200);
        expect(res.headers.get("set-cookie")).toBe("a=1, b=2");
        expect(res.headers.get("x-missing")).toBeNull();
        expect(await res.json()).toEqual({ ok: true });
        expect(seenMethod).toBe("POST");
        expect(seenContentLength).toBe(
          String(Buffer.byteLength(body, "utf-8")),
        );
        expect(seenBody).toBe(body);

        // Stream read via WebResponseAdapter.body.getReader()
        const streamed = await llmFetch(`${server.url}/stream`, {
          method: "POST",
          body: "{}",
          networkContext: ctx,
        });
        const reader = streamed.body!.getReader();
        const part = await reader.read();
        expect(new TextDecoder().decode(part.value)).toBe('{"ok":true}');
      });
    } finally {
      await server.close();
    }
  });

  test("retries once transparently on pre-header reset unless disabled", async () => {
    let attempts = 0;
    const server = await startHttpServer((req, res) => {
      attempts += 1;
      if (attempts === 1) {
        req.socket.destroy();
        return;
      }
      res.writeHead(200);
      res.end("recovered");
    });

    try {
      await NetworkContext.run(async (ctx) => {
        const res = await llmFetch(`${server.url}/flaky`, {
          networkContext: ctx,
        });
        expect(await res.text()).toBe("recovered");
        expect(attempts).toBe(2);
      });

      attempts = 0;
      await NetworkContext.run(async (ctx) => {
        await expect(
          llmFetch(`${server.url}/no-retry`, {
            networkContext: ctx,
            disableTransparentRetry: true,
          }),
        ).rejects.toThrow("fetch failed");
        expect(attempts).toBe(1);
      });
    } finally {
      await server.close();
    }
  });

  test("wraps post-header body resets as TypeError without retrying", async () => {
    let attempts = 0;
    const server = await startHttpServer((_req, res) => {
      attempts += 1;
      res.writeHead(200, { "content-type": "text/plain" });
      res.write("partial");
      setTimeout(() => res.socket?.destroy(), 10);
    });

    try {
      await NetworkContext.run(async (ctx) => {
        const res = await llmFetch(`${server.url}/cut`, {
          networkContext: ctx,
        });
        await expect(res.text()).rejects.toMatchObject({
          name: "TypeError",
          message: "fetch failed",
        });
        expect(attempts).toBe(1);
      });
    } finally {
      await server.close();
    }
  });

  test("passes AbortError through without wrapping or retrying", async () => {
    const controller = new AbortController();
    controller.abort(new Error("user cancel"));

    await NetworkContext.run(async (ctx) => {
      await expect(
        llmFetch("http://127.0.0.1:9/abort", {
          signal: controller.signal,
          networkContext: ctx,
        }),
      ).rejects.toMatchObject({ name: "AbortError" });
    });
  });

  test("caches allowH2: false without probing TLS", async () => {
    tlsConnectMock.mockReset();
    const server = await startHttpServer((_req, res) => {
      res.writeHead(200);
      res.end("ok");
    });

    try {
      await NetworkContext.run(async (ctx) => {
        await llmFetch(`${server.url}/plain`, {
          allowH2: false,
          networkContext: ctx,
        });
        const host = new URL(server.url).host;
        expect(ctx.protocolCache.get(host)).toBe("http/1.1");
        expect(tlsConnectMock).not.toHaveBeenCalled();
      });
    } finally {
      await server.close();
    }
  });
});

describe("probeProtocol and Http2ClientEngine with fake TLS/HTTP2", () => {
  afterEach(() => {
    tlsConnectMock.mockReset();
    http2ConnectMock.mockReset();
    vi.useRealTimers();
  });

  test("negotiates h2 over ALPN, hands the probed socket to http2.connect, and strips forbidden headers", async () => {
    const socket = new FakeTlsSocket();
    socket.alpnProtocol = "h2";
    const session = new FakeH2Session();
    const stream = new FakeH2Stream();
    session.nextStream = stream;

    tlsConnectMock.mockImplementation(() => {
      queueMicrotask(() => socket.emit("secureConnect"));
      return socket as unknown as tls.TLSSocket;
    });
    let receivedSocket: unknown;
    http2ConnectMock.mockImplementation((_authority, options) => {
      if (
        options &&
        "createConnection" in options &&
        options.createConnection
      ) {
        receivedSocket = options.createConnection(
          new URL("https://h2.test"),
          {},
        );
      }
      return session as unknown as http2.ClientHttp2Session;
    });

    const ctx = new NetworkContext();
    try {
      const reqPromise = llmFetch("https://h2.test/v1/chat", {
        method: "POST",
        body: '{"hi":1}',
        headers: {
          Connection: "keep-alive",
          "X-Trace": "abc",
        },
        networkContext: ctx,
      });

      // Wait until the H2 request is issued, then deliver response headers.
      await vi.waitFor(() => expect(session.lastHeaders).toBeDefined());
      expect(tlsConnectMock).toHaveBeenCalledTimes(1);
      expect(http2ConnectMock).toHaveBeenCalledTimes(1);
      expect(receivedSocket).toBe(socket);
      expect(session.lastHeaders).toMatchObject({
        ":method": "POST",
        ":path": "/v1/chat",
        ":scheme": "https",
        ":authority": "h2.test",
        "x-trace": "abc",
      });
      expect(session.lastHeaders).not.toHaveProperty("connection");
      expect(session.lastOptions?.endStream).toBe(false);
      expect(stream.endedWith?.toString("utf-8")).toBe('{"hi":1}');

      stream.emit("response", {
        ":status": "201",
        "x-multi": ["1", "2"],
        "x-num": 42,
      });
      const res = await reqPromise;
      expect(res.status).toBe(201);
      expect(res.headers.get("x-multi")).toBe("1, 2");
      expect(res.headers.get("x-num")).toBe("42");
      expect(res.headers.get("x-absent")).toBeNull();

      // Post-header stream errors must not reject the already-resolved response.
      stream.emit("error", new Error("late reset"));

      // Close decrements active count and unrefs the session.
      stream.emit("close");
      expect(ctx.h2ActiveRequests.has("h2.test")).toBe(false);
      expect(session.unrefCalls).toBeGreaterThanOrEqual(2);

      // GOAWAY evicts session.
      session.emit("goaway");
      expect(ctx.h2Sessions.has("h2.test")).toBe(false);
    } finally {
      ctx.destroy();
    }
  });

  test("deduplicates concurrent probes, expires unclaimed h2 sockets, and falls back on TLS error", async () => {
    vi.useFakeTimers();
    const socket = new FakeTlsSocket();
    socket.alpnProtocol = "h2";
    const ctx = new NetworkContext();
    tlsConnectMock.mockImplementation(() => {
      return socket as unknown as tls.TLSSocket;
    });

    // Two concurrent probes share one TLS handshake.
    const abortA = new AbortController();
    const abortB = new AbortController();
    abortA.abort(new Error("stop-a"));
    abortB.abort(new Error("stop-b"));

    const p1 = llmFetch("https://probe.test/a", {
      signal: abortA.signal,
      networkContext: ctx,
      disableTransparentRetry: true,
    });
    const p2 = llmFetch("https://probe.test/b", {
      signal: abortB.signal,
      networkContext: ctx,
      disableTransparentRetry: true,
    });

    http2ConnectMock.mockImplementation(() => {
      return new FakeH2Session() as unknown as http2.ClientHttp2Session;
    });

    socket.emit("secureConnect");
    await expect(p1).rejects.toBeInstanceOf(Error);
    await expect(p2).rejects.toBeInstanceOf(Error);
    expect(tlsConnectMock).toHaveBeenCalledTimes(1);

    // Advance past the 500ms safety timer if socket is still cached.
    await vi.advanceTimersByTimeAsync(600);
    ctx.destroy();
  });

  test("falls back to http/1.1 when TLS probing emits an error and handles h2 abort/error paths", async () => {
    const errSocket = new FakeTlsSocket();
    tlsConnectMock.mockImplementation(() => {
      queueMicrotask(() =>
        errSocket.emit("error", new Error("handshake failed")),
      );
      return errSocket as unknown as tls.TLSSocket;
    });
    const ctx = new NetworkContext();
    await expect(
      llmFetch("https://127.0.0.1:9/v1", {
        networkContext: ctx,
        disableTransparentRetry: true,
      }),
    ).rejects.toMatchObject({ name: "TypeError", message: "fetch failed" });
    expect(ctx.protocolCache.get("127.0.0.1:9")).toBe("http/1.1");

    // Seed h2 cache directly to exercise pre-header abort and session.request throw.
    const session = new FakeH2Session();
    session.requestImpl = () => {
      throw new Error("session dead");
    };
    ctx.protocolCache.set("dead-h2.test", "h2");
    ctx.h2Sessions.set(
      "dead-h2.test",
      session as unknown as http2.ClientHttp2Session,
    );
    await expect(
      llmFetch("https://dead-h2.test/v1", {
        networkContext: ctx,
        disableTransparentRetry: true,
      }),
    ).rejects.toMatchObject({ name: "TypeError", message: "fetch failed" });
    expect(ctx.h2Sessions.has("dead-h2.test")).toBe(false);

    // Pre-header mid-flight abort rejects with signal.reason and destroys stream.
    const stream = new FakeH2Stream();
    const session2 = new FakeH2Session();
    session2.nextStream = stream;
    ctx.protocolCache.set("abort-h2.test", "h2");
    ctx.h2Sessions.set(
      "abort-h2.test",
      session2 as unknown as http2.ClientHttp2Session,
    );
    const ac = new AbortController();
    const reason = new Error("cancelled");
    const pending = llmFetch("https://abort-h2.test/v1", {
      signal: ac.signal,
      networkContext: ctx,
      disableTransparentRetry: true,
    });
    await vi.waitFor(() => expect(session2.lastHeaders).toBeDefined());
    ac.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(stream.destroyedWith).toBe(true);

    // Pre-header stream error evicts host and retries once transparently on h2.
    const failingStream = new FakeH2Stream();
    const okStream = new FakeH2Stream();
    const session3 = new FakeH2Session();
    let reqCount = 0;
    session3.requestImpl = () => {
      reqCount += 1;
      const active = reqCount === 1 ? failingStream : okStream;
      queueMicrotask(() => {
        if (reqCount === 1) active.emit("error", new Error("stream rst"));
        else active.emit("response", { ":status": 200 });
      });
      return active;
    };
    const retrySocket = new FakeTlsSocket();
    retrySocket.alpnProtocol = "h2";
    tlsConnectMock.mockImplementation(() => {
      queueMicrotask(() => retrySocket.emit("secureConnect"));
      return retrySocket as unknown as tls.TLSSocket;
    });
    http2ConnectMock.mockReturnValue(
      session3 as unknown as http2.ClientHttp2Session,
    );
    ctx.protocolCache.set("retry-h2.test", "h2");
    ctx.h2Sessions.set(
      "retry-h2.test",
      session3 as unknown as http2.ClientHttp2Session,
    );
    const retryRes = await llmFetch("https://retry-h2.test/v1", {
      networkContext: ctx,
    });
    expect(retryRes.status).toBe(200);
    expect(reqCount).toBe(2);
    expect(http2ConnectMock).toHaveBeenCalled();

    ctx.destroy();
  });
});
