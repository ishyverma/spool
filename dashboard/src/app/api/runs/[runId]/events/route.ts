import { engineConfig } from "@/lib/spool";

export const dynamic = "force-dynamic";

/**
 * The run's event stream for the browser: EventSource cannot send the API key, so this
 * opens the engine's stream with it and passes the bytes through unchanged. The engine's
 * stream ends when the browser leaves, through the aborted request.
 */
export async function GET(
  request: Request,
  { params }: { readonly params: Promise<{ readonly runId: string }> },
): Promise<Response> {
  const { runId } = await params;
  const config = engineConfig();
  const upstream = await fetch(`${config.url}/v1/runs/${encodeURIComponent(runId)}/events`, {
    headers: { authorization: `Bearer ${config.apiKey}` },
    signal: request.signal,
    cache: "no-store",
  });
  return new Response(upstream.body, {
    status: upstream.status,
    headers: {
      "content-type": upstream.headers.get("content-type") ?? "text/plain",
      "cache-control": "no-cache",
      "x-accel-buffering": "no",
    },
  });
}
