/**
 * Pins `awaitLaunch`'s settle-once contract: code 0, a signal kill (`null`), or
 * the timeout resolve true and unref; a non-zero exit or spawn error resolves
 * false. Timer cases restore real timers in `finally`.
 */
import { EventEmitter } from "node:events";
import { describe, expect, test, vi } from "vitest";

import { awaitLaunch, type LaunchChild } from "../../src/libs/core/launch.ts";

class FakeChild extends EventEmitter implements LaunchChild {
  public unrefCalls = 0;

  public unref(): void {
    this.unrefCalls++;
  }
}

/**
 * Keeps its listeners attached after settling so a second signal can be
 * delivered, simulating a close/error race in the real child process.
 */
class StickyChild extends FakeChild {
  public override removeAllListeners(): this {
    return this;
  }
}

describe("awaitLaunch", () => {
  test("resolves true, detaches, and clears listeners on a successful exit", async () => {
    const child = new FakeChild();
    const settled = awaitLaunch(child, 1_000);

    child.emit("close", 0);

    await expect(settled).resolves.toBe(true);
    expect(child.unrefCalls).toBe(1);
    expect(child.listenerCount("close")).toBe(0);
    expect(child.listenerCount("error")).toBe(0);
  });

  test("resolves false without detaching on a non-zero exit", async () => {
    const child = new FakeChild();
    const settled = awaitLaunch(child, 1_000);

    child.emit("close", 1);

    await expect(settled).resolves.toBe(false);
    expect(child.unrefCalls).toBe(0);
  });

  test("treats a signal-terminated child as a successful launch", async () => {
    const child = new FakeChild();
    const settled = awaitLaunch(child, 1_000);

    child.emit("close", null);

    await expect(settled).resolves.toBe(true);
    expect(child.unrefCalls).toBe(1);
  });

  test("resolves false when the child fails to spawn", async () => {
    const child = new FakeChild();
    const settled = awaitLaunch(child, 1_000);

    child.emit("error");

    await expect(settled).resolves.toBe(false);
    expect(child.unrefCalls).toBe(0);
    expect(child.listenerCount("close")).toBe(0);
    expect(child.listenerCount("error")).toBe(0);
  });

  test("resolves true after the timeout while the child is still alive", async () => {
    vi.useFakeTimers();
    try {
      const child = new FakeChild();
      const settled = awaitLaunch(child, 250);

      await vi.advanceTimersByTimeAsync(250);

      await expect(settled).resolves.toBe(true);
      expect(child.unrefCalls).toBe(1);
      expect(child.listenerCount("close")).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test("clears the pending timeout once the child settles", async () => {
    vi.useFakeTimers();
    try {
      const child = new FakeChild();
      const settled = awaitLaunch(child, 1_000);

      child.emit("close", 1);

      await expect(settled).resolves.toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test("ignores a second settle signal after the first one wins", async () => {
    const child = new StickyChild();
    const settled = awaitLaunch(child, 1_000);

    child.emit("close", 0);
    child.emit("error");

    await expect(settled).resolves.toBe(true);
    expect(child.unrefCalls).toBe(1);
  });
});
