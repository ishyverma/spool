import { notFound } from "next/navigation";
import { RunView } from "@/components/run-view";
import { EngineError, engineConfig, getRun } from "@/lib/spool";

export const dynamic = "force-dynamic";

/** One run: rendered on the server as it is now, then kept live in the browser. */
export default async function RunPage({
  params,
}: {
  readonly params: Promise<{ readonly runId: string }>;
}) {
  const { runId } = await params;
  try {
    const detail = await getRun(engineConfig(), runId);
    return <RunView initial={detail} />;
  } catch (error) {
    if (
      error instanceof EngineError &&
      (error.code === "not_found" || error.code === "invalid_argument")
    ) {
      notFound();
    }
    throw error;
  }
}
