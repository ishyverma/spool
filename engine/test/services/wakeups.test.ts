import { describe, expect, it } from "vitest";
import { Wakeups } from "../../src/services/wakeups.js";

/** Settles to "woken" or "timed out", so a test can see which ended a wait. */
function outcome(wait: Promise<boolean>): Promise<string> {
  return wait.then((woken) => (woken ? "woken" : "timed out"));
}

describe("Wakeups", () => {
  it("wakes one waiter per notification, the one that has waited longest", async () => {
    const wakeups = new Wakeups();
    const signal = new AbortController().signal;
    const first = outcome(wakeups.wait("q", 10_000, signal));
    const second = outcome(wakeups.wait("q", 10_000, signal));

    expect(wakeups.notify("q")).toBe(true);
    expect(await first).toBe("woken");
    expect(wakeups.notify("q")).toBe(true);
    expect(await second).toBe("woken");
    expect(wakeups.notify("q")).toBe(false);
  });

  it("wakes only waiters on the notified queue", async () => {
    const wakeups = new Wakeups();
    const signal = new AbortController().signal;
    const other = outcome(wakeups.wait("other", 50, signal));
    expect(wakeups.notify("q")).toBe(false);
    expect(await other).toBe("timed out");
  });

  it("falls back to the poll interval when no notification comes", async () => {
    const wakeups = new Wakeups();
    const started = performance.now();
    expect(await outcome(wakeups.wait("q", 30, new AbortController().signal))).toBe("timed out");
    expect(performance.now() - started).toBeGreaterThanOrEqual(25);
    // A waiter that timed out is gone: the next notification finds no one.
    expect(wakeups.notify("q")).toBe(false);
  });

  it("ends a wait when its signal aborts, and forgets the waiter", async () => {
    const wakeups = new Wakeups();
    const controller = new AbortController();
    const wait = outcome(wakeups.wait("q", 10_000, controller.signal));
    controller.abort();
    expect(await wait).toBe("timed out");
    expect(wakeups.notify("q")).toBe(false);
  });

  it("wakes every waiter at once after missed notifications, such as a reconnect", async () => {
    const wakeups = new Wakeups();
    const signal = new AbortController().signal;
    const waits = [
      outcome(wakeups.wait("a", 10_000, signal)),
      outcome(wakeups.wait("b", 10_000, signal)),
      outcome(wakeups.wait("a", 10_000, signal)),
    ];
    wakeups.notifyAll();
    expect(await Promise.all(waits)).toEqual(["woken", "woken", "woken"]);
  });
});
