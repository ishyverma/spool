"use server";

import { redirect } from "next/navigation";
import { z } from "zod";
import { cancelRun, engineConfig, replayRun } from "@/lib/spool";

const runId = z.uuid();

/** Cancels the run (F14); the page's event stream shows the result. */
export async function cancel(formData: FormData): Promise<void> {
  await cancelRun(engineConfig(), runId.parse(formData.get("runId")));
}

/** Replays the run from a step as a new run (F14), and opens the new run. */
export async function replay(formData: FormData): Promise<void> {
  const id = runId.parse(formData.get("runId"));
  const fromSeq = z.coerce.number().int().min(0).parse(formData.get("fromSeq"));
  const { runId: replayId } = await replayRun(engineConfig(), id, fromSeq);
  redirect(`/runs/${replayId}`);
}
