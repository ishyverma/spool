/** The engine's bound: a sleep longer than a year is refused as a likely bug. */
export const MAX_DURATION_MS = 365 * 24 * 60 * 60 * 1000;

const UNIT_MS = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

/**
 * A length of time: whole milliseconds as a number, or a number with a unit as a string,
 * such as "500ms", "30s", "5m", "1.5h" or "7d".
 */
export type Duration = number | `${number}${keyof typeof UNIT_MS}`;

const PATTERN = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/;

/** Whole milliseconds from 0 to 365 days; throws a RangeError on anything else. */
export function toMilliseconds(duration: Duration): number {
  let ms: number;
  if (typeof duration === "number") {
    if (!Number.isInteger(duration)) {
      throw new RangeError(
        `a duration in milliseconds must be a whole number, not ${String(duration)}`,
      );
    }
    ms = duration;
  } else {
    const match = PATTERN.exec(duration);
    const unit = match?.[2];
    if (match?.[1] === undefined || unit === undefined || !(unit in UNIT_MS)) {
      throw new RangeError(
        `"${duration}" is not a duration: use a number and one of ms, s, m, h or d, such as "30s"`,
      );
    }
    // The pattern admits only these units, checked just above.
    ms = Math.round(Number(match[1]) * UNIT_MS[unit as keyof typeof UNIT_MS]);
  }
  if (ms < 0 || ms > MAX_DURATION_MS) {
    throw new RangeError(`a duration must be from 0 to 365 days, not ${String(ms)} ms`);
  }
  return ms;
}

/**
 * A duration from text, such as an environment variable: whole milliseconds ("1500") or a
 * number with a unit ("30s", "24h"). Throws a RangeError on anything else.
 */
export function parseDuration(text: string): number {
  if (/^\d+$/.test(text)) return toMilliseconds(Number(text));
  // toMilliseconds checks the text against the unit pattern at runtime, which is what the
  // Duration template type describes; this only lets an unchecked string reach that check.
  return toMilliseconds(text as Duration);
}
