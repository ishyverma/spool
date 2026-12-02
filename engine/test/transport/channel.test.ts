import { describe, expect, it } from "vitest";
import { Channel } from "../../src/transport/channel.js";

async function drain<T>(channel: Channel<T>): Promise<T[]> {
  const items: T[] = [];
  for await (const item of channel) items.push(item);
  return items;
}

describe("Channel", () => {
  it("delivers pushed items in order, then ends when closed", async () => {
    const channel = new Channel<number>();
    const received = drain(channel);

    channel.push(1);
    channel.push(2);
    channel.close();

    expect(await received).toEqual([1, 2]);
  });

  it("delivers items pushed before anyone reads", async () => {
    const channel = new Channel<string>();
    channel.push("a");
    channel.push("b");
    channel.close();

    expect(await drain(channel)).toEqual(["a", "b"]);
  });

  it("drops items pushed after close and says so", () => {
    const channel = new Channel<number>();
    channel.close();

    expect(channel.push(1)).toBe(false);
  });

  it("delivers what was queued, then throws the error it was closed with", async () => {
    const channel = new Channel<number>();
    channel.push(1);
    channel.close(new Error("boom"));
    const items: number[] = [];

    await expect(
      (async () => {
        for await (const item of channel) items.push(item);
      })(),
    ).rejects.toThrow("boom");
    expect(items).toEqual([1]);
  });

  it("ignores a second close, keeping the first outcome", async () => {
    const channel = new Channel<number>();
    channel.close();
    channel.close(new Error("late"));

    expect(await drain(channel)).toEqual([]);
  });
});
