interface StepEvent<Kind extends string> {
  readonly event: Kind;
  readonly worker: string;
  readonly runId: string;
  readonly attempt: number;
  readonly step: string;
}

/** What a harness worker prints, one JSON object per line, for the driver to follow. */
export type WorkerEvent =
  | { readonly event: "started"; readonly worker: string }
  | {
      readonly event: "attempt";
      readonly worker: string;
      readonly runId: string;
      readonly attempt: number;
    }
  | StepEvent<"executing">
  | StepEvent<"replayed">
  | {
      readonly event: "log";
      readonly worker: string;
      readonly level: string;
      readonly message: string;
      /** The SDK's stable code for why a run stopped, when the line has one. */
      readonly code?: string;
      /** The message of the error the line was about, if any. */
      readonly error?: string;
    }
  | { readonly event: "stopped"; readonly worker: string };

export type EventOf<K extends WorkerEvent["event"]> = Extract<WorkerEvent, { event: K }>;

export function isWorkerEvent(value: unknown): value is WorkerEvent {
  return typeof value === "object" && value !== null && "event" in value && "worker" in value;
}

/** A line predicate for one kind of worker event, optionally with a condition on it. */
export function isEvent<K extends WorkerEvent["event"]>(
  kind: K,
  matches: (event: EventOf<K>) => boolean = () => true,
) {
  return (line: unknown): line is EventOf<K> =>
    // TypeScript cannot narrow a union by a generic discriminant; the check makes it true.
    isWorkerEvent(line) && line.event === kind && matches(line as EventOf<K>);
}
