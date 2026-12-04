import type postgres from "postgres";
import { percentiles, type Percentiles } from "./stats.js";

export interface Measurements {
  readonly runs: number;
  readonly succeeded: number;
  /**
   * Enqueue-to-start: from the trigger's commit to the first step's start. The start is
   * the first step's report commit minus the step's own duration, so it also includes the
   * report's round trip: an upper bound on dispatch latency.
   */
  readonly dispatchLagMs: Percentiles;
  /** Step-ack latency: from one step's recorded finish to the next step's start. */
  readonly stepGapMs: Percentiles;
  /**
   * Steps recorded per second, from the first trigger to the last step's finish: every
   * step counts and the tail is included, so it slightly understates a sustained rate and
   * never overstates it.
   */
  readonly stepsPerSec: number;
  /**
   * From the last trigger to the last step's finish: near the latency of one run when the
   * engine keeps up, growing with the backlog when it does not.
   */
  readonly drainMs: number;
  /**
   * The most runs running at once: between a run's first step's start and its last step's
   * finish. With slow steps (agent-realistic) it shows how many runs the engine carried.
   */
  readonly peakRunning: number;
}

/**
 * Reads a finished point back from the database. Every timestamp comes from the database
 * clock, so neither the harness's clock nor the workers' clocks can skew the numbers.
 * Runs created in the first `warmupMs` are excluded from latency.
 */
export async function measure(
  sql: postgres.Sql,
  options: { readonly warmupMs: number },
): Promise<Measurements> {
  const [counts] = await sql<{ runs: number; succeeded: number }[]>`
    SELECT count(*)::int AS runs, count(*) FILTER (WHERE status = 'succeeded')::int AS succeeded
    FROM runs`;
  const lags = await sql<{ ms: number }[]>`
    WITH origin AS (SELECT min(created_at) AS t0 FROM runs)
    SELECT extract(epoch FROM s.started_at - r.created_at)::float8 * 1000 AS ms
    FROM runs r JOIN steps s ON s.run_id = r.id AND s.seq = 0, origin
    WHERE r.created_at >= origin.t0 + make_interval(secs => ${options.warmupMs / 1000})`;
  const gaps = await sql<{ ms: number }[]>`
    WITH origin AS (SELECT min(created_at) AS t0 FROM runs),
    ordered AS (
      SELECT s.started_at,
             lag(s.finished_at) OVER (PARTITION BY s.run_id ORDER BY s.seq) AS previous_finish
      FROM steps s JOIN runs r ON r.id = s.run_id, origin
      WHERE r.created_at >= origin.t0 + make_interval(secs => ${options.warmupMs / 1000})
    )
    SELECT extract(epoch FROM started_at - previous_finish)::float8 * 1000 AS ms
    FROM ordered WHERE previous_finish IS NOT NULL`;
  const [span] = await sql<{ steps: number; spanMs: number | null; drainMs: number | null }[]>`
    SELECT (SELECT count(*) FROM steps)::int AS steps,
           extract(epoch FROM (SELECT max(finished_at) FROM steps)
                              - (SELECT min(created_at) FROM runs))::float8 * 1000 AS "spanMs",
           extract(epoch FROM (SELECT max(finished_at) FROM steps)
                              - (SELECT max(created_at) FROM runs))::float8 * 1000 AS "drainMs"`;
  // Each run adds one at its first start and removes one at its last finish; at a tie the
  // finish counts first, so the peak never counts a run that ended as the next began.
  const [peak] = await sql<{ peak: number | null }[]>`
    WITH spans AS (
      SELECT min(started_at) AS first_start, max(finished_at) AS last_finish
      FROM steps GROUP BY run_id
    ),
    edges AS (
      SELECT first_start AS at, 1 AS delta FROM spans
      UNION ALL
      SELECT last_finish, -1 FROM spans
    )
    SELECT max(running)::int AS peak
    FROM (SELECT sum(delta) OVER (ORDER BY at, delta ROWS UNBOUNDED PRECEDING) AS running FROM edges) AS r`;
  const spanMs = span?.spanMs ?? Number.NaN;
  return {
    runs: counts?.runs ?? 0,
    succeeded: counts?.succeeded ?? 0,
    // A negative gap can only come from rounding in the derived start; clamp it to zero.
    dispatchLagMs: percentiles(lags.map((row) => Math.max(0, row.ms))),
    stepGapMs: percentiles(gaps.map((row) => Math.max(0, row.ms))),
    stepsPerSec: spanMs > 0 ? ((span?.steps ?? 0) * 1000) / spanMs : Number.NaN,
    drainMs: span?.drainMs ?? Number.NaN,
    peakRunning: peak?.peak ?? 0,
  };
}
