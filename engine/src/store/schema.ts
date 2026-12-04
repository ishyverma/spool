import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  customType,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

const bytea = customType<{ data: Buffer }>({ dataType: () => "bytea" });
const instant = (name: string) => timestamp(name, { withTimezone: true });

/** One row per workflow execution. */
export const runs = pgTable(
  "runs",
  {
    id: uuid("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    workflow: text("workflow").notNull(),
    status: text("status").notNull(),
    input: jsonb("input").notNull(),
    output: jsonb("output"),
    error: jsonb("error"),
    idempotencyKey: text("idempotency_key"),
    /**
     * Limits how many runs with this key run at once (F10); kept on the run so a woken
     * run's task gets it again.
     */
    concurrencyKey: text("concurrency_key"),
    /** The queue the run was triggered on; null for runs from before it was kept. */
    queue: text("queue"),
    /** For a replay (F14, D16): the run it copied its first steps from, and from which seq. */
    replayOf: uuid("replay_of"),
    replayFrom: integer("replay_from"),
    createdAt: instant("created_at").notNull().defaultNow(),
    updatedAt: instant("updated_at").notNull().defaultNow(),
  },
  (t) => [
    check("runs_replay_check", sql`(${t.replayOf} IS NULL) = (${t.replayFrom} IS NULL)`),
    check(
      "runs_status_check",
      sql`${t.status} IN ('queued','running','sleeping','waiting','succeeded','failed','cancelled')`,
    ),
    // Run listings, newest first (ids are UUIDv7). Neither index covers status, whose
    // changes stay HOT updates: tenant_id never changes, and error is set only when a run
    // fails, so the partial index is the dead-letter view without indexing status (D110).
    index("runs_tenant").on(t.tenantId, t.id.desc().nullsFirst()),
    index("runs_failed")
      .on(t.id.desc().nullsFirst())
      .where(sql`${t.error} IS NOT NULL`),
  ],
);

/** Separate from runs so uniqueness survives partitioning runs later. */
export const idempotencyKeys = pgTable(
  "idempotency_keys",
  {
    tenantId: text("tenant_id").notNull(),
    workflow: text("workflow").notNull(),
    key: text("key").notNull(),
    runId: uuid("run_id").notNull(),
    inputHash: bytea("input_hash").notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.workflow, t.key] })],
);

/** The final result of each step. Replay reads this. */
export const steps = pgTable(
  "steps",
  {
    runId: uuid("run_id").notNull(),
    seq: integer("seq").notNull(),
    name: text("name").notNull(),
    kind: text("kind").notNull(),
    status: text("status").notNull(),
    output: jsonb("output"),
    error: jsonb("error"),
    attempts: integer("attempts").notNull().default(1),
    /** For kind llm: the model, as the provider names it. */
    model: text("model"),
    tokensIn: integer("tokens_in"),
    tokensOut: integer("tokens_out"),
    costUsd: numeric("cost_usd", { precision: 12, scale: 6 }),
    startedAt: instant("started_at").notNull(),
    finishedAt: instant("finished_at"),
  },
  (t) => [
    primaryKey({ columns: [t.runId, t.seq] }),
    // 'rate': a token taken from a rate limit's bucket before a step (F11, D104).
    check("steps_kind_check", sql`${t.kind} IN ('run','sleep','wait_event','llm','rate')`),
    check("steps_status_check", sql`${t.status} IN ('succeeded','failed')`),
    check(
      "steps_llm_check",
      sql`(${t.kind} = 'llm') = (${t.model} IS NOT NULL) AND (${t.model} IS NULL) = (${t.tokensIn} IS NULL) AND (${t.model} IS NULL) = (${t.tokensOut} IS NULL)`,
    ),
  ],
);

/** Append-only history of failed attempts. */
export const stepAttempts = pgTable(
  "step_attempts",
  {
    runId: uuid("run_id").notNull(),
    seq: integer("seq").notNull(),
    failure: integer("failure").notNull(),
    error: jsonb("error").notNull(),
    startedAt: instant("started_at").notNull(),
    finishedAt: instant("finished_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.runId, t.seq, t.failure] })],
);

/**
 * Hot dispatch queue: at most one row per runnable or leased run.
 * Storage parameters are set in a custom migration; Drizzle cannot express them.
 */
export const tasks = pgTable(
  "tasks",
  {
    id: bigint("id", { mode: "bigint" }).primaryKey().generatedAlwaysAsIdentity(),
    runId: uuid("run_id").notNull().unique(),
    queue: text("queue").notNull(),
    tenantId: text("tenant_id").notNull(),
    workflow: text("workflow").notNull(),
    concurrencyKey: text("concurrency_key"),
    priority: smallint("priority").notNull().default(0),
    runAfter: instant("run_after").notNull().defaultNow(),
    /** Fencing token: incremented by every claim and used for nothing else. */
    attempt: integer("attempt").notNull().default(0),
    stepFailures: integer("step_failures").notNull().default(0),
    leaseExpiries: integer("lease_expiries").notNull().default(0),
    leaseOwner: text("lease_owner"),
    leaseExpiresAt: instant("lease_expires_at"),
  },
  (t) => [
    // The claim takes turns across tenants (D101): it steps from tenant to tenant on this
    // index, then reads each tenant's runnable tasks in priority and age order.
    index("tasks_fair")
      .on(t.queue, t.tenantId, t.priority.desc().nullsFirst(), t.runAfter)
      .where(sql`${t.leaseOwner} IS NULL`),
    index("tasks_leases")
      .on(t.leaseExpiresAt)
      .where(sql`${t.leaseOwner} IS NOT NULL`),
    // Counts a key's running runs, which are its leased tasks (D103).
    index("tasks_running_keys")
      .on(t.concurrencyKey)
      .where(sql`${t.leaseOwner} IS NOT NULL AND ${t.concurrencyKey} IS NOT NULL`),
    check("tasks_lease_check", sql`(${t.leaseOwner} IS NULL) = (${t.leaseExpiresAt} IS NULL)`),
  ],
);

/**
 * Runs parked on a sleep or an event. wake_at is the wake time or the event timeout. A
 * parked run has no task, so the wait keeps where its task goes when it wakes.
 */
export const waits = pgTable(
  "waits",
  {
    runId: uuid("run_id").primaryKey(),
    seq: integer("seq").notNull(),
    tenantId: text("tenant_id").notNull(),
    queue: text("queue").notNull(),
    workflow: text("workflow").notNull(),
    /** The journal name an event wait is recorded under when it ends. */
    stepName: text("step_name"),
    kind: text("kind").notNull(),
    wakeAt: instant("wake_at").notNull(),
    eventName: text("event_name"),
    match: jsonb("match"),
  },
  (t) => [
    index("waits_wake").on(t.wakeAt),
    index("waits_event")
      .on(t.tenantId, t.eventName)
      .where(sql`${t.kind} = 'event'`),
    check("waits_kind_check", sql`${t.kind} IN ('sleep','event')`),
    check(
      "waits_event_check",
      sql`(${t.kind} = 'event') = (${t.eventName} IS NOT NULL) AND (${t.eventName} IS NULL) = (${t.match} IS NULL)`,
    ),
    check("waits_step_name_check", sql`(${t.kind} = 'event') = (${t.stepName} IS NOT NULL)`),
  ],
);

/** Received events, kept so one that arrives before its wait is not lost. */
export const events = pgTable(
  "events",
  {
    id: bigint("id", { mode: "bigint" }).primaryKey().generatedAlwaysAsIdentity(),
    tenantId: text("tenant_id").notNull(),
    name: text("name").notNull(),
    payload: jsonb("payload").notNull(),
    createdAt: instant("created_at").notNull().defaultNow(),
  },
  (t) => [index("events_lookup").on(t.tenantId, t.name, t.createdAt)],
);

/**
 * Which events each run has received, so a run never takes the same event twice: not for
 * two waits, and not again on replay.
 */
export const eventDeliveries = pgTable(
  "event_deliveries",
  {
    runId: uuid("run_id").notNull(),
    eventId: bigint("event_id", { mode: "bigint" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.runId, t.eventId] })],
);

/**
 * Concurrency limits (F10): at most `max_running` runs with this key run at once. What is
 * running is not stored: it is the key's leased tasks, counted when a claim needs it, so
 * there is no counter to drift (D103).
 */
export const concurrencySlots = pgTable(
  "concurrency_slots",
  {
    key: text("key").primaryKey(),
    maxRunning: integer("max_running").notNull(),
  },
  (t) => [check("concurrency_slots_max_running_check", sql`${t.maxRunning} >= 1`)],
);

/**
 * Rate limits (F11): a token bucket per key, refilled lazily on the database clock. Tokens
 * may go below zero: a step that takes one then is a reservation, and waits until the
 * bucket has refilled past it (D104).
 */
export const rateBuckets = pgTable(
  "rate_buckets",
  {
    key: text("key").primaryKey(),
    capacity: integer("capacity").notNull(),
    refillPerSec: numeric("refill_per_sec").notNull(),
    tokens: numeric("tokens").notNull(),
    updatedAt: instant("updated_at").notNull(),
  },
  (t) => [
    check("rate_buckets_capacity_check", sql`${t.capacity} >= 1`),
    check("rate_buckets_refill_check", sql`${t.refillPerSec} > 0`),
  ],
);

/**
 * Runs someone is following live, by the engine serving them (D114): engines forward a
 * ctx.llm call's tokens only for runs in here. Each row expires unless its engine renews
 * it, so an engine that died leaves nothing behind for long.
 */
export const runWatches = pgTable(
  "run_watches",
  {
    runId: uuid("run_id").notNull(),
    engineId: text("engine_id").notNull(),
    expiresAt: instant("expires_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.runId, t.engineId] }),
    index("run_watches_expiry").on(t.expiresAt),
  ],
);
