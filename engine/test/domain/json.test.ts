import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { jsonProblem, MAX_JSON_DEPTH } from "../../src/domain/json.js";

const LIMIT = 256 * 1024;

/** Any code unit, including NUL and unpaired surrogates. */
const hostileUnit = fc.oneof(
  fc.string({ unit: "binary", minLength: 1, maxLength: 1 }),
  fc.constantFrom("\u0000", "\ud800", "\udfff"),
);

function nested(depth: number): unknown {
  let value: unknown = 1;
  for (let level = 0; level < depth; level++) value = level % 2 === 0 ? [value] : { k: value };
  return value;
}

describe("jsonProblem", () => {
  it("accepts every JSON value made of well-formed, NUL-free text", () => {
    fc.assert(
      fc.property(fc.jsonValue({ maxDepth: 10 }), (value) => {
        const text = JSON.stringify(value);
        fc.pre(!text.includes("\\u0000") && text.isWellFormed());
        expect(jsonProblem(value, LIMIT)).toBeUndefined();
      }),
      { numRuns: 500 },
    );
  });

  it("rejects exactly the values with NUL or unpaired surrogates in any string or key", () => {
    fc.assert(
      fc.property(fc.jsonValue({ maxDepth: 6, stringUnit: hostileUnit }), (value) => {
        const strings: string[] = [];
        JSON.stringify(value, (key, inner: unknown) => {
          strings.push(key);
          if (typeof inner === "string") strings.push(inner);
          return inner;
        });
        const bad = strings.some((text) => text.includes("\u0000") || !text.isWellFormed());

        expect(jsonProblem(value, LIMIT) !== undefined).toBe(bad);
      }),
      { numRuns: 500 },
    );
  });

  it("reports a missing value as required", () => {
    expect(jsonProblem(undefined, LIMIT)).toBe("is required");
  });

  it.each([
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["a nested -Infinity", { a: [Number.NEGATIVE_INFINITY] }],
    ["a nested undefined", [undefined]],
    ["a function", () => 1],
    ["a bigint", 1n],
    ["a Date", new Date(0)],
    ["a Map", new Map()],
  ])("rejects %s", (_case, value) => {
    expect(jsonProblem(value, LIMIT)).toBeDefined();
  });

  it("allows nesting up to the depth cap and rejects one level more", () => {
    expect(jsonProblem(nested(MAX_JSON_DEPTH), LIMIT)).toBeUndefined();
    expect(jsonProblem(nested(MAX_JSON_DEPTH + 1), LIMIT)).toMatch(/deep/);
  });

  it("rejects 100,000 levels of nesting without overflowing the stack", () => {
    expect(jsonProblem(nested(100_000), LIMIT)).toMatch(/deep/);
  });

  it("measures size in UTF-8 bytes of the JSON text", () => {
    const fits = "é".repeat((LIMIT - 2) / 2);

    expect(jsonProblem(fits, LIMIT)).toBeUndefined();
    expect(jsonProblem(`${fits}a`, LIMIT)).toMatch(/bytes/);
  });

  it("never echoes the rejected content", () => {
    expect(jsonProblem({ password: "hunter2\u0000" }, LIMIT)).not.toContain("hunter2");
  });
});
