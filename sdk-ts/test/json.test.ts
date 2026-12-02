import { describe, expect, it } from "vitest";
import { toStoredJson } from "../src/json.js";

describe("toStoredJson", () => {
  it("returns what the journal will store, so first runs and replays see the same value", () => {
    const date = new Date("2026-12-02T10:00:00.000Z");
    expect(toStoredJson({ at: date, skip: undefined, n: 1 }, "x")).toEqual({
      at: "2026-12-02T10:00:00.000Z",
      n: 1,
    });
  });

  it("stores undefined as null", () => {
    expect(toStoredJson(undefined, "x")).toBeNull();
  });

  it("names the value when it cannot be stored", () => {
    expect(() => toStoredJson({ big: 1n }, 'the output of step "a"')).toThrow(
      'the output of step "a" cannot be stored as JSON',
    );
  });
});
