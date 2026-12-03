export const STEPS = ["fetch-sources", "summarize", "write-report"] as const;
export type StepName = (typeof STEPS)[number];

export const WORKFLOW = "kill-demo";
