import { describe, expect, it } from "vitest";
import { GroupCommit, type ItemOutcome } from "../../src/services/group-commit.js";

interface Item {
  readonly key: string;
  readonly value: number;
}

/** A flush the test controls: records each batch and settles when told to. */
function controlledFlush() {
  const batches: Item[][] = [];
  const pending: (() => void)[] = [];
  const flush = (items: readonly Item[]): Promise<ItemOutcome<number>[]> => {
    batches.push([...items]);
    return new Promise((resolve) => {
      pending.push(() => {
        resolve(
          items.map((item) =>
            item.value < 0
              ? { ok: false, error: new Error(`bad ${item.key}`) }
              : { ok: true, value: item.value * 10 },
          ),
        );
      });
    });
  };
  const settleNext = async () => {
    pending.shift()?.();
    // Let the batcher react to the settled flush before the test looks again.
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { flush, batches, settleNext };
}

describe("GroupCommit", () => {
  it("flushes at once when idle, so a lone item waits for nothing", async () => {
    const { flush, batches, settleNext } = controlledFlush();
    const group = new GroupCommit(flush, { maxBatch: 10, maxFlushes: 1, key: (i: Item) => i.key });

    const result = group.submit({ key: "a", value: 1 });
    expect(batches).toEqual([[{ key: "a", value: 1 }]]);
    await settleNext();
    await expect(result).resolves.toBe(10);
  });

  it("gathers items that arrive while flushes are in progress into the next batch", async () => {
    const { flush, batches, settleNext } = controlledFlush();
    const group = new GroupCommit(flush, { maxBatch: 10, maxFlushes: 1, key: (i: Item) => i.key });

    const first = group.submit({ key: "a", value: 1 });
    const later = ["b", "c", "d"].map((key, n) => group.submit({ key, value: n + 2 }));
    expect(batches).toHaveLength(1);

    await settleNext();
    expect(batches[1]?.map((i) => i.key)).toEqual(["b", "c", "d"]);
    await settleNext();
    await expect(Promise.all([first, ...later])).resolves.toEqual([10, 20, 30, 40]);
  });

  it("runs up to maxFlushes batches at once and caps each at maxBatch", async () => {
    const { flush, batches, settleNext } = controlledFlush();
    const group = new GroupCommit(flush, { maxBatch: 2, maxFlushes: 2, key: (i: Item) => i.key });

    const results = Array.from({ length: 7 }, (_, n) =>
      group.submit({ key: `k${String(n)}`, value: n }),
    );
    // Two flushes start (one item each, as they were idle), the rest wait.
    expect(batches.map((b) => b.length)).toEqual([1, 1]);
    for (let i = 0; i < 6; i++) await settleNext();
    expect(batches.map((b) => b.length)).toEqual([1, 1, 2, 2, 1]);
    await expect(Promise.all(results)).resolves.toEqual([0, 10, 20, 30, 40, 50, 60]);
  });

  it("never puts two items with the same key in one batch", async () => {
    const { flush, batches, settleNext } = controlledFlush();
    const group = new GroupCommit(flush, { maxBatch: 10, maxFlushes: 1, key: (i: Item) => i.key });

    const results = [
      group.submit({ key: "x", value: 1 }),
      group.submit({ key: "x", value: 2 }),
      group.submit({ key: "y", value: 3 }),
      group.submit({ key: "x", value: 4 }),
    ];
    for (let i = 0; i < 4; i++) await settleNext();
    expect(batches.map((b) => b.map((i) => `${i.key}${String(i.value)}`))).toEqual([
      ["x1"],
      ["x2", "y3"],
      ["x4"],
    ]);
    await expect(Promise.all(results)).resolves.toEqual([10, 20, 30, 40]);
  });

  it("fails only the items that failed, and every item when the whole flush fails", async () => {
    const { flush, settleNext } = controlledFlush();
    const group = new GroupCommit(flush, { maxBatch: 10, maxFlushes: 1, key: (i: Item) => i.key });
    // Expectations are attached before the flushes settle, so no rejection goes unhandled.
    const good = expect(group.submit({ key: "a", value: 1 })).resolves.toBe(10);
    const bad = expect(group.submit({ key: "b", value: -1 })).rejects.toThrow("bad b");
    await settleNext();
    await settleNext();
    await good;
    await bad;

    const broken = new GroupCommit<Item, number>(() => Promise.reject(new Error("down")), {
      maxBatch: 10,
      maxFlushes: 1,
      key: (i) => i.key,
    });
    await expect(
      Promise.allSettled([
        broken.submit({ key: "a", value: 1 }),
        broken.submit({ key: "b", value: 2 }),
      ]),
    ).resolves.toMatchObject([
      { status: "rejected", reason: new Error("down") },
      { status: "rejected", reason: new Error("down") },
    ]);
  });
});
