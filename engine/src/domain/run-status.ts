/** Mirrors the `runs_status_check` constraint. */
export const RUN_STATUSES = [
  "queued",
  "running",
  "sleeping",
  "waiting",
  "succeeded",
  "failed",
  "cancelled",
] as const;

export type RunStatus = (typeof RUN_STATUSES)[number];

/**
 * Every legal status change, in one place. A run is queued until a worker reports its
 * first step, parks while sleeping or waiting, and goes back to queued when it wakes. A
 * queued run may park at once: its first step, or the first after a wake, can be a sleep
 * or a wait.
 * Terminal statuses have no way out: replaying a failed run creates a new run (D16).
 */
const TRANSITIONS: Readonly<Record<RunStatus, readonly RunStatus[]>> = {
  queued: ["running", "sleeping", "waiting", "succeeded", "failed", "cancelled"],
  running: ["sleeping", "waiting", "succeeded", "failed", "cancelled"],
  sleeping: ["queued", "cancelled"],
  waiting: ["queued", "cancelled"],
  succeeded: [],
  failed: [],
  cancelled: [],
};

export function canTransition(from: RunStatus, to: RunStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

/**
 * The statuses a run may be in for a change to `to` to be legal. Store queries guard
 * their UPDATEs with it, so the database applies the same table the code does.
 */
export function statusesThatCanBecome(to: RunStatus): RunStatus[] {
  return RUN_STATUSES.filter((from) => canTransition(from, to));
}

export function isTerminal(status: RunStatus): boolean {
  return TRANSITIONS[status].length === 0;
}
