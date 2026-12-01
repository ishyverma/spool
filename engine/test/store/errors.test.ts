import { describe, expect, it } from "vitest";
import { isDatabaseUnavailable } from "../../src/store/errors.js";

const withCode = (code: string) => Object.assign(new Error("x"), { code });

describe("isDatabaseUnavailable", () => {
  it.each([
    "57P01",
    "08006",
    "CONNECTION_CLOSED",
    "CONNECTION_DESTROYED",
    "ECONNREFUSED",
    "CONNECT_TIMEOUT",
  ])("treats %s as a lost connection", (code) => {
    expect(isDatabaseUnavailable(withCode(code))).toBe(true);
  });

  it.each(["23505", "23514", "42P01", "22P02", "40001", "UNDEFINED_VALUE"])(
    "does not retry %s, which a retry cannot fix",
    (code) => {
      expect(isDatabaseUnavailable(withCode(code))).toBe(false);
    },
  );

  it.each([
    ["a plain error", new Error("x")],
    ["a string", "57P01"],
    ["a numeric code", Object.assign(new Error("x"), { code: 57 })],
  ])("rejects %s", (_case, value) => {
    expect(isDatabaseUnavailable(value)).toBe(false);
  });
});
