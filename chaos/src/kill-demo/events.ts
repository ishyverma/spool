interface StepEvent<Kind extends string> {
  readonly event: Kind;
  readonly worker: string;
  readonly runId: string;
  readonly attempt: number;
  readonly step: string;
}

/** What a demo worker prints, one JSON object per line, for the driver to follow. */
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
    }
  | { readonly event: "stopped"; readonly worker: string };

export const STEPS = ["fetch-sources", "summarize", "write-report"] as const;
export type StepName = (typeof STEPS)[number];

export const WORKFLOW = "kill-demo";

export function isWorkerEvent(value: unknown): value is WorkerEvent {
  return typeof value === "object" && value !== null && "event" in value && "worker" in value;
}
