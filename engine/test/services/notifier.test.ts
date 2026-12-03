import { pino } from "pino";
import { describe, expect, it } from "vitest";
import { ANY_QUEUE, TaskNotifier } from "../../src/services/notifier.js";
import { Wakeups } from "../../src/services/wakeups.js";

const silent = pino({ level: "silent" });

/** A publish the test controls: records payloads and settles when told to. */
function controlledPublish() {
  const sent: string[] = [];
  const pending: (() => void)[] = [];
  const publish = (payload: string) => {
    sent.push(payload);
    return new Promise<void>((resolve) => pending.push(resolve));
  };
  const settle = async () => {
    pending.shift()?.();
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { publish, sent, settle };
}

describe("TaskNotifier", () => {
  it("wakes a local idle stream at once, without waiting for the publish", async () => {
    const wakeups = new Wakeups();
    const { publish, sent } = controlledPublish();
    const notifier = new TaskNotifier(wakeups, publish, silent);
    const woken = wakeups.wait("q", 10_000, new AbortController().signal);

    notifier.claimable("q");

    expect(await woken).toBe(true);
    expect(sent).toEqual(["q"]);
  });

  it("folds a burst into one publish in flight and one after it, per queue", async () => {
    const { publish, sent, settle } = controlledPublish();
    const notifier = new TaskNotifier(new Wakeups(), publish, silent);

    for (let i = 0; i < 50; i++) notifier.claimable("q");
    notifier.claimable("other");
    expect(sent).toEqual(["q", "other"]);

    await settle();
    expect(sent).toEqual(["q", "other", "q"]);
    await settle();
    await settle();
    expect(sent).toEqual(["q", "other", "q"]);
  });

  it("announces work on any queue with the empty payload, which no queue name can be", async () => {
    const wakeups = new Wakeups();
    const { publish, sent } = controlledPublish();
    const notifier = new TaskNotifier(wakeups, publish, silent);
    const waits = ["a", "b"].map((queue) =>
      wakeups.wait(queue, 10_000, new AbortController().signal),
    );

    notifier.claimableAnywhere();

    expect(await Promise.all(waits)).toEqual([true, true]);
    expect(sent).toEqual([ANY_QUEUE]);
    expect(ANY_QUEUE).toBe("");
  });

  it("keeps going when a publish fails: the poll covers the missed wake-up", async () => {
    const failures: string[] = [];
    const logger = pino({ level: "warn" }, { write: (line: string) => failures.push(line) });
    const notifier = new TaskNotifier(
      new Wakeups(),
      () => Promise.reject(new Error("down")),
      logger,
    );

    notifier.claimable("q");
    await new Promise((resolve) => setImmediate(resolve));
    notifier.claimable("q");
    await new Promise((resolve) => setImmediate(resolve));

    expect(failures.length).toBeGreaterThanOrEqual(1);
  });
});
