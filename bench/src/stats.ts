/** Latency summary: the PRD reports p50, p95, p99 and max, never averages alone. */
export interface Percentiles {
  readonly count: number;
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
  readonly max: number;
}

/**
 * Nearest-rank percentiles: the value below which `p`% of samples fall, always an observed
 * sample (no interpolation), so a p99 is a latency some run really had. Empty input gives
 * NaN for every percentile, which the report shows as missing rather than as zero.
 */
export function percentiles(samples: readonly number[]): Percentiles {
  if (samples.length === 0) {
    return { count: 0, p50: Number.NaN, p95: Number.NaN, p99: Number.NaN, max: Number.NaN };
  }
  const sorted = samples.toSorted((a, b) => a - b);
  const rank = (p: number): number => {
    const index = Math.ceil((p / 100) * sorted.length) - 1;
    // In range: index is between 0 and length - 1 for p in (0, 100].
    return sorted[Math.min(sorted.length - 1, Math.max(0, index))] ?? Number.NaN;
  };
  return {
    count: sorted.length,
    p50: rank(50),
    p95: rank(95),
    p99: rank(99),
    max: sorted.at(-1) ?? Number.NaN,
  };
}

/** The middle value of an odd-length list, or the lower middle of an even one. */
export function medianBy<T>(items: readonly T[], key: (item: T) => number): T {
  if (items.length === 0) throw new RangeError("median of an empty list");
  const sorted = items.toSorted((a, b) => key(a) - key(b));
  const middle = sorted[Math.floor((sorted.length - 1) / 2)];
  if (middle === undefined) throw new RangeError("median of an empty list");
  return middle;
}

/**
 * Cumulative CPU time from `ps -o time=`, in seconds. Formats: "MM:SS.ss" (macOS),
 * "HH:MM:SS" and "D-HH:MM:SS" (Linux procps).
 */
export function parseCpuTime(text: string): number {
  const trimmed = text.trim();
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(trimmed);
  if (match === null) throw new Error(`not a ps CPU time: "${trimmed}"`);
  const [, days, hours, minutes, seconds] = match;
  return (
    Number(days ?? 0) * 86_400 +
    Number(hours ?? 0) * 3600 +
    Number(minutes ?? 0) * 60 +
    Number(seconds ?? 0)
  );
}

/** One CSV line: numbers as they are, text quoted when it needs to be. */
export function csvLine(values: readonly (string | number | null)[]): string {
  return values
    .map((value) => {
      if (value === null) return "";
      if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
      return /[",\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
    })
    .join(",");
}
