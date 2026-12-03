import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deleteRateLimit, setRateLimit, takeTokens } from "../../src/store/limits.js";
import { createTestDatabase, type TestDatabase } from "../support/database.js";

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => {
  await db.drop();
});

const freshKey = () => `rate-${randomUUID()}`;

/** Moves a bucket's clock back, as if `seconds` had passed since it was last used. */
async function age(key: string, seconds: number): Promise<void> {
  await db.sql`
    UPDATE rate_buckets SET updated_at = updated_at - make_interval(secs => ${seconds})
    WHERE key = ${key}`;
}

describe("token buckets", () => {
  it("starts full, then makes each taker wait its turn for the refill", async () => {
    const key = freshKey();
    await setRateLimit(db.sql, key, 3, 2);

    const waits = [];
    for (let n = 0; n < 5; n++) waits.push(await takeTokens(db.sql, key, 1));

    // Two tokens a second: the fourth is due in 500 ms, the fifth 500 ms after that.
    expect(waits.slice(0, 3)).toEqual([0, 0, 0]);
    expect(waits[3]).toBeGreaterThan(400);
    expect(waits[3]).toBeLessThanOrEqual(500);
    expect(waits[4]).toBeGreaterThan(900);
    expect(waits[4]).toBeLessThanOrEqual(1000);
  });

  it("refills with time on the database clock, up to its capacity", async () => {
    const key = freshKey();
    await setRateLimit(db.sql, key, 2, 1);
    await takeTokens(db.sql, key, 1);
    await takeTokens(db.sql, key, 1);
    expect(await takeTokens(db.sql, key, 1)).toBeGreaterThan(0);

    // An hour idle refills far past the capacity, which caps it: two tokens, no more.
    await age(key, 3600);
    expect([
      await takeTokens(db.sql, key, 1),
      await takeTokens(db.sql, key, 1),
      await takeTokens(db.sql, key, 1),
    ]).toEqual([0, 0, expect.any(Number)]);
  });

  it("takes a cost of several tokens at once", async () => {
    const key = freshKey();
    await setRateLimit(db.sql, key, 10, 10);

    expect(await takeTokens(db.sql, key, 10)).toBe(0);
    const wait = await takeTokens(db.sql, key, 5);

    expect(wait).toBeGreaterThan(400);
    expect(wait).toBeLessThanOrEqual(500);
  });

  it("does not limit a key without a bucket, nor one whose bucket was removed", async () => {
    const key = freshKey();
    await setRateLimit(db.sql, key, 1, 0.001);
    await takeTokens(db.sql, key, 1);
    expect(await deleteRateLimit(db.sql, key)).toBe(true);
    expect(await deleteRateLimit(db.sql, key)).toBe(false);

    expect(await takeTokens(db.sql, key, 1)).toBe(0);
    expect(await takeTokens(db.sql, freshKey(), 1)).toBe(0);
  });

  it("keeps a changed bucket's reservations, capped at the new capacity", async () => {
    const key = freshKey();
    await setRateLimit(db.sql, key, 5, 1);
    for (let n = 0; n < 7; n++) await takeTokens(db.sql, key, 1);

    await setRateLimit(db.sql, key, 5, 2);
    const [row] = await db.sql<{ tokens: string }[]>`
      SELECT round(tokens)::text AS tokens FROM rate_buckets WHERE key = ${key}`;

    // Seven taken from five: two reserved ahead, which the new rate refills faster.
    expect(row?.tokens).toBe("-2");
    expect(await takeTokens(db.sql, key, 1)).toBeLessThanOrEqual(1500);
  });

  it("gives concurrent takers distinct places: no token is promised twice", async () => {
    const key = freshKey();
    // One token per 100 s: the test's own running time cannot refill one.
    await setRateLimit(db.sql, key, 5, 0.01);
    const pool = postgres(db.url, { max: 20 });
    try {
      const waits = await Promise.all(
        Array.from({ length: 40 }, () => pool.begin((tx) => takeTokens(tx, key, 1))),
      );

      const sorted = waits.toSorted((a, b) => a - b);
      expect(sorted.filter((wait) => wait === 0)).toHaveLength(5);
      // Each reserved taker waits one whole token (100 s) longer than the one before.
      for (let n = 6; n < sorted.length; n++) {
        expect((sorted[n] ?? 0) - (sorted[n - 1] ?? 0)).toBeGreaterThan(99_000);
      }
    } finally {
      await pool.end();
    }
  });
});
