import type { ClientHttp2Session } from "node:http2";
import type { TLSSocket } from "node:tls";

import { afterEach, describe, expect, test, vi } from "vitest";

import {
  NetworkContext,
  StreamController,
  destroyFallbackGlobalContext,
  getGlobalFallbackContext,
} from "../../src/libs/LLM/LLMNetwork.ts";

interface FakeSocket {
  destroyed: boolean;
  destroyCalls: number;
  endCalls: number;
  destroy(): void;
  end(): void;
}

/**
 * Only the socket members `NetworkContext` touches; `destroyed` is
 * load-bearing because the context checks it before destroying or ending, so a
 * fake that never flips it changes which calls are observed.
 */
function fakeSocket(): FakeSocket {
  return {
    destroyed: false,
    destroyCalls: 0,
    endCalls: 0,
    destroy() {
      this.destroyed = true;
      this.destroyCalls++;
    },
    end() {
      this.endCalls++;
    },
  };
}

interface FakeH2Session {
  destroyed: boolean;
  closed: boolean;
  closeCalls: number;
  destroyCalls: number;
  close(callback?: () => void): void;
  destroy(): void;
}

/**
 * `shutdown` races `close(callback)` against a one-second drain timeout, so the
 * fake resolves the callback immediately to pin the graceful path; `closed` and
 * `destroyed` gate repeat close/destroy calls like a real session.
 */
function fakeH2Session(): FakeH2Session {
  return {
    destroyed: false,
    closed: false,
    closeCalls: 0,
    destroyCalls: 0,
    close(callback?: () => void) {
      this.closeCalls++;
      this.closed = true;
      callback?.();
    },
    destroy() {
      this.destroyed = true;
      this.destroyCalls++;
    },
  };
}

const AUTHORITY = "api.example.com";

/**
 * `NetworkContext` lifecycle and `StreamController` timers, driven by
 * hand-written socket/session doubles rather than real sockets. Fake timers
 * are restored in `afterEach` so later tests in this file see real timers.
 */
describe("NetworkContext lifecycle", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test("starts alive with empty connection state", () => {
    const ctx = new NetworkContext();

    expect(ctx.isDestroyed()).toBe(false);
    expect(ctx.h2Sessions.size).toBe(0);
    expect(ctx.establishedSockets.size).toBe(0);
    expect(ctx.protocolCache.size).toBe(0);

    ctx.destroy();
  });

  test("evicts cached protocol, socket, session and idle timer for a host", () => {
    vi.useFakeTimers();
    const ctx = new NetworkContext();
    const socket = fakeSocket();
    const session = fakeH2Session();
    let timerFired = false;

    ctx.protocolCache.set(AUTHORITY, "h2");
    ctx.pendingProbes.set(AUTHORITY, Promise.resolve("h2"));
    ctx.establishedSockets.set(AUTHORITY, socket as unknown as TLSSocket);
    ctx.h2Sessions.set(AUTHORITY, session as unknown as ClientHttp2Session);
    ctx.h2IdleTimers.set(
      AUTHORITY,
      setTimeout(() => {
        timerFired = true;
      }, 1000),
    );
    ctx.h2ActiveRequests.set(AUTHORITY, 2);

    ctx.evictHost(AUTHORITY);
    vi.advanceTimersByTime(2000);

    expect(timerFired).toBe(false);
    expect(socket.destroyed).toBe(true);
    expect(session.destroyed).toBe(true);
    expect(ctx.protocolCache.has(AUTHORITY)).toBe(false);
    expect(ctx.pendingProbes.has(AUTHORITY)).toBe(false);
    expect(ctx.establishedSockets.has(AUTHORITY)).toBe(false);
    expect(ctx.h2Sessions.has(AUTHORITY)).toBe(false);
    expect(ctx.h2IdleTimers.has(AUTHORITY)).toBe(false);
    expect(ctx.h2ActiveRequests.has(AUTHORITY)).toBe(false);

    ctx.destroy();
  });

  test("shuts down sessions and sockets gracefully", async () => {
    vi.useFakeTimers();
    const ctx = new NetworkContext();
    const socket = fakeSocket();
    const session = fakeH2Session();

    ctx.h2Sessions.set(AUTHORITY, session as unknown as ClientHttp2Session);
    ctx.establishedSockets.set(AUTHORITY, socket as unknown as TLSSocket);
    ctx.h2IdleTimers.set(
      AUTHORITY,
      setTimeout(() => {
        /* replaced during shutdown */
      }, 60_000),
    );
    ctx.probeSafetyTimers.add(
      setTimeout(() => {
        /* cleared during shutdown */
      }, 60_000),
    );

    const shutdown = ctx.shutdown();
    await vi.runAllTimersAsync();
    await shutdown;

    expect(session.closeCalls).toBe(1);
    expect(socket.endCalls).toBe(1);
    expect(ctx.isDestroyed()).toBe(true);
    expect(ctx.h2Sessions.size).toBe(0);
    expect(ctx.establishedSockets.size).toBe(0);
    expect(ctx.h2IdleTimers.size).toBe(0);
    expect(ctx.probeSafetyTimers.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("shutdown and destroy are idempotent", async () => {
    const ctx = new NetworkContext();

    await ctx.shutdown();
    await ctx.shutdown();
    ctx.destroy();
    ctx.destroy();

    expect(ctx.isDestroyed()).toBe(true);
  });

  test("run() disposes the context after success and after failure", async () => {
    let succeeded: NetworkContext | undefined;
    const value = await NetworkContext.run((ctx) => {
      succeeded = ctx;
      return Promise.resolve(42);
    });

    expect(value).toBe(42);
    expect(succeeded?.isDestroyed()).toBe(true);

    let failed: NetworkContext | undefined;
    await expect(
      NetworkContext.run((ctx) => {
        failed = ctx;
        return Promise.reject(new Error("boom"));
      }),
    ).rejects.toThrow("boom");
    expect(failed?.isDestroyed()).toBe(true);
  });

  test("reuses the fallback context until it is destroyed", () => {
    destroyFallbackGlobalContext();

    const first = getGlobalFallbackContext();
    expect(getGlobalFallbackContext()).toBe(first);
    expect(first.isDestroyed()).toBe(false);

    destroyFallbackGlobalContext();
    expect(first.isDestroyed()).toBe(true);

    const second = getGlobalFallbackContext();
    expect(second).not.toBe(first);
    expect(second.isDestroyed()).toBe(false);

    destroyFallbackGlobalContext();
    // Destroying twice must not throw.
    destroyFallbackGlobalContext();
  });
});

describe("StreamController timers", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test("aborts the signal when the hard timer elapses", () => {
    vi.useFakeTimers();
    const controller = new StreamController();

    expect(controller.signal.aborted).toBe(false);

    controller.startHardTimer("hard timeout", 100);
    vi.advanceTimersByTime(99);
    expect(controller.signal.aborted).toBe(false);

    vi.advanceTimersByTime(1);
    expect(controller.signal.aborted).toBe(true);
    expect(controller.signal.reason).toBeInstanceOf(Error);
    const reason = controller.signal.reason as Error & { code?: string };
    expect(reason.name).toBe("AbortError");
    expect(reason.message).toBe("hard timeout");
    // The code distinguishes a timer from a user cancel, so callers can retry.
    expect(reason.code).toBe("TIMEOUT_ERROR");
  });

  test("restarts the hard timer from the latest call", () => {
    vi.useFakeTimers();
    const controller = new StreamController();

    controller.startHardTimer("first", 100);
    vi.advanceTimersByTime(60);
    controller.startHardTimer("second", 100);
    vi.advanceTimersByTime(60);

    expect(controller.signal.aborted).toBe(false);

    vi.advanceTimersByTime(40);
    expect(controller.signal.aborted).toBe(true);
    expect((controller.signal.reason as Error).message).toBe("second");
  });

  test("resets the idle timer on each activity", () => {
    vi.useFakeTimers();
    const controller = new StreamController();

    controller.resetIdleTimer("idle", 100);
    vi.advanceTimersByTime(80);
    controller.resetIdleTimer("idle", 100);
    vi.advanceTimersByTime(80);
    expect(controller.signal.aborted).toBe(false);

    vi.advanceTimersByTime(20);
    expect(controller.signal.aborted).toBe(true);
    const reason = controller.signal.reason as Error & { code?: string };
    expect(reason.message).toBe("idle");
    expect(reason.code).toBe("TIMEOUT_ERROR");
  });

  test("clearTimers prevents pending aborts and leaves no timers behind", () => {
    vi.useFakeTimers();
    const controller = new StreamController();

    controller.startHardTimer("hard", 50);
    controller.resetIdleTimer("idle", 50);
    controller.clearTimers();

    vi.advanceTimersByTime(1000);

    expect(controller.signal.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("abort() propagates a caller-provided reason", () => {
    const controller = new StreamController();
    const reason = new Error("cancelled by user");

    controller.abort(reason);

    expect(controller.signal.aborted).toBe(true);
    expect(controller.signal.reason).toBe(reason);
  });
});
