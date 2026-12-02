/**
 * Bounds one run's journal, and so the journal a claim ships to a worker. Real agent runs
 * have tens of steps; a run past this is almost certainly a loop bug.
 */
export const MAX_STEPS_PER_RUN = 1000;

/** Where a run's journal stands relative to one reported step. */
export interface JournalPosition {
  /** The seq the next new step must have: steps are 0..next-1 with no gaps. */
  readonly next: number;
  /** The name recorded at the reported seq, if that seq is already recorded. */
  readonly nameAtSeq: string | undefined;
}

export type StepReportOutcome =
  | { readonly kind: "record" }
  /** Already recorded under the same name: a retry after a lost reply. Acknowledge it. */
  | { readonly kind: "duplicate" }
  /** Recorded under another name: the workflow code changed while the run was in flight. */
  | { readonly kind: "mismatch" }
  | { readonly kind: "gap"; readonly expected: number }
  | { readonly kind: "too_many_steps" };

/**
 * Decides what a step report means for the journal. Steps run strictly in sequence (D15),
 * so a report is either the next step, a repeat of a recorded one, or a client error.
 * A recorded step is never overwritten: replay must return exactly what ran.
 */
export function classifyStepReport(
  position: JournalPosition,
  report: { readonly seq: number; readonly name: string },
): StepReportOutcome {
  if (report.seq < position.next) {
    return position.nameAtSeq === report.name ? { kind: "duplicate" } : { kind: "mismatch" };
  }
  if (report.seq > position.next) return { kind: "gap", expected: position.next };
  if (report.seq >= MAX_STEPS_PER_RUN) return { kind: "too_many_steps" };
  return { kind: "record" };
}
