import { pino } from "pino";
import { describe, expect, it } from "vitest";
import {
  chunkText,
  MAX_TOKEN_CHUNK_BYTES,
  parseTokenPayload,
  TokenHub,
  TokenRelay,
  type LiveTokens,
} from "../../src/services/live-tokens.js";

const silent = pino({ level: "silent" });

describe("live tokens", () => {
  it("splits text under the NOTIFY limit without breaking a character", () => {
    const text = "héllo wörld ✓ ".repeat(2000);
    const chunks = chunkText(text);

    expect(chunks.join("")).toBe(text);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(Buffer.byteLength(chunk)).toBeLessThanOrEqual(MAX_TOKEN_CHUNK_BYTES);
    }
    expect(chunkText("")).toEqual([]);
  });

  it("forwards only the tokens of watched runs, every chunk as its own payload", async () => {
    const sent: string[] = [];
    const relay = new TokenRelay((payload) => {
      sent.push(payload);
      return Promise.resolve();
    }, silent);
    relay.setWatched(["watched"]);

    expect(relay.forward({ runId: "unwatched", seq: 0, text: "dropped" })).toBe(false);
    expect(
      relay.forward({ runId: "watched", seq: 2, text: "x".repeat(MAX_TOKEN_CHUNK_BYTES + 1) }),
    ).toBe(true);
    await Promise.resolve();

    expect(sent.map((p) => parseTokenPayload(p))).toEqual([
      { runId: "watched", seq: 2, text: "x".repeat(MAX_TOKEN_CHUNK_BYTES) },
      { runId: "watched", seq: 2, text: "x" },
    ]);
    for (const payload of sent) expect(Buffer.byteLength(payload)).toBeLessThan(8000);
  });

  it.each(["not json", "[]", '{"r":"x","s":"1","t":"a"}', '{"r":1,"s":1,"t":"a"}'])(
    "drops a malformed payload: %s",
    (payload) => {
      expect(parseTokenPayload(payload)).toBeUndefined();
    },
  );

  it("hands tokens to a run's viewers until they leave", () => {
    const hub = new TokenHub();
    const seen: LiveTokens[] = [];
    const leave = hub.subscribe("r", (tokens) => seen.push(tokens));
    hub.subscribe("other", () => {
      throw new Error("a viewer of another run got the tokens");
    });

    hub.deliver({ runId: "r", seq: 0, text: "a" });
    leave();
    hub.deliver({ runId: "r", seq: 0, text: "b" });

    expect(seen.map((t) => t.text)).toEqual(["a"]);
  });
});
