"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { cancel, replay } from "@/app/runs/[runId]/actions";
import { runDetailSchema, type RunDetail } from "@/lib/schema";
import { formatDuration, layoutTimeline } from "@/lib/timeline";
import { StatusBadge } from "./status-badge";

const FINISHED = new Set(["succeeded", "failed", "cancelled"]);

/**
 * A run, live: a snapshot from the engine's event stream replaces the page's copy each time
 * the run changes, and model text streams in under its step as it is produced (F15, F16).
 */
export function RunView({ initial }: { readonly initial: RunDetail }) {
  const [detail, setDetail] = useState(initial);
  const [live, setLive] = useState<Record<number, string>>({});
  const [now, setNow] = useState(() => Date.now());
  const runId = initial.run.runId;
  const finished = FINISHED.has(detail.run.status);

  useEffect(() => {
    if (FINISHED.has(initial.run.status)) return;
    const source = new EventSource(`/api/runs/${runId}/events`);
    source.addEventListener("snapshot", (event) => {
      const parsed = runDetailSchema.safeParse(JSON.parse(String(event.data)));
      if (parsed.success) setDetail(parsed.data);
    });
    source.addEventListener("token", (event) => {
      const token: unknown = JSON.parse(String(event.data));
      if (typeof token !== "object" || token === null) return;
      if (!("seq" in token) || !("text" in token)) return;
      const { seq, text } = token;
      if (typeof seq !== "number" || typeof text !== "string") return;
      setLive((current) => ({ ...current, [seq]: (current[seq] ?? "") + text }));
    });
    source.addEventListener("end", () => {
      source.close();
    });
    return () => {
      source.close();
    };
  }, [runId, initial.run.status]);

  // A running run's timeline grows with the clock.
  useEffect(() => {
    if (finished) return;
    const timer = setInterval(() => {
      setNow(Date.now());
    }, 500);
    return () => {
      clearInterval(timer);
    };
  }, [finished]);

  const timeline = useMemo(() => layoutTimeline(detail, now), [detail, now]);
  const { run } = detail;
  const nextSeq = detail.steps.length;

  return (
    <>
      <h1 className="actions">
        <span className="mono">{run.runId}</span> <StatusBadge status={run.status} />
      </h1>
      <div className="panel">
        <dl className="facts">
          <Fact label="Workflow" value={run.workflow} />
          <Fact label="Tenant" value={run.tenantId} />
          <Fact label="Queue" value={run.queue ?? "default"} />
          <Fact label="Created" value={new Date(run.createdAt).toLocaleString()} />
          <Fact label="Steps recorded" value={String(detail.steps.length)} />
          <Fact label="Failed attempts" value={String(detail.attempts.length)} />
          {run.replayOf !== undefined && (
            <div>
              <dt>Replay of</dt>
              <dd className="mono">
                <Link href={`/runs/${run.replayOf}`}>{run.replayOf}</Link> from step{" "}
                {run.replayFrom}
              </dd>
            </div>
          )}
          {detail.wait !== undefined && (
            <Fact
              label={
                detail.wait.kind === "sleep"
                  ? "Sleeping until"
                  : `Waiting for "${detail.wait.eventName ?? ""}"`
              }
              value={
                detail.wait.wakeAt === undefined
                  ? "–"
                  : new Date(detail.wait.wakeAt).toLocaleString()
              }
            />
          )}
          {detail.task !== undefined && detail.task.stepFailures > 0 && (
            <Fact label="Next try" value={new Date(detail.task.runAfter).toLocaleString()} />
          )}
        </dl>
        <div className="actions" style={{ padding: "0 16px 16px" }}>
          {!finished && (
            <form action={cancel}>
              <input type="hidden" name="runId" value={run.runId} />
              <button type="submit" className="danger">
                Cancel run
              </button>
            </form>
          )}
          {finished && (
            <form action={replay} className="actions">
              <input type="hidden" name="runId" value={run.runId} />
              <label className="muted" htmlFor="fromSeq">
                Replay from step
              </label>
              <select
                id="fromSeq"
                name="fromSeq"
                defaultValue={String(nextSeq > 0 ? nextSeq - 1 : 0)}
              >
                {Array.from({ length: nextSeq + 1 }, (_, seq) => (
                  <option key={seq} value={seq}>
                    {seq < nextSeq
                      ? `${String(seq)}: ${detail.steps[seq]?.name ?? ""}`
                      : `${String(seq)}: after the last`}
                  </option>
                ))}
              </select>
              <button type="submit">Replay</button>
            </form>
          )}
        </div>
      </div>

      <h2>Timeline · {formatDuration(timeline.spanMs)}</h2>
      <div className="panel timeline">
        {timeline.bars.map((bar) => (
          <div className="lane" key={bar.key}>
            <span className="mono" title={bar.name}>
              {bar.seq}. {bar.name}
            </span>
            <div className="track">
              <div
                className={`bar bar-${bar.kind}`}
                style={{ left: `${String(bar.left)}%`, width: `${String(bar.width)}%` }}
                title={`${bar.failed ? "failed attempt" : bar.kind} · ${formatDuration(bar.endMs - bar.startMs)}`}
              />
            </div>
            <span className="muted">{formatDuration(bar.endMs - bar.startMs)}</span>
          </div>
        ))}
        {timeline.bars.length === 0 && <p className="muted">No steps yet.</p>}
      </div>

      <h2>Steps</h2>
      <div className="panel">
        <details className="step">
          <summary>
            <strong>Input</strong>
          </summary>
          <Json value={detail.input} />
        </details>
        {detail.steps.map((step) => (
          <details className="step" key={step.seq}>
            <summary>
              <span className="mono">{step.seq}.</span>
              <strong>{step.name}</strong>
              <span className="muted">{step.kind}</span>
              {step.attempts > 1 && <span className="muted">{step.attempts} tries</span>}
              {step.llm !== undefined && (
                <span className="muted">
                  {step.llm.model} · {step.llm.inputTokens} in / {step.llm.outputTokens} out
                  {step.llm.costUsd === undefined ? "" : ` · $${step.llm.costUsd.toFixed(4)}`}
                </span>
              )}
            </summary>
            <Json value={step.output ?? null} />
            <Attempts detail={detail} seq={step.seq} />
          </details>
        ))}
        {!finished && (
          <div className="step">
            <strong>
              {nextSeq}. {detail.attempts.some((a) => a.seq === nextSeq) ? "retrying" : "next step"}
            </strong>
            {live[nextSeq] !== undefined && <pre className="live">{live[nextSeq]}</pre>}
            <Attempts detail={detail} seq={nextSeq} />
          </div>
        )}
        {detail.output !== undefined && (
          <details className="step" open>
            <summary>
              <strong>Output</strong>
            </summary>
            <Json value={detail.output} />
          </details>
        )}
        {detail.error !== undefined && (
          <details className="step" open>
            <summary>
              <strong style={{ color: "var(--bad)" }}>Error</strong>
            </summary>
            <Json value={detail.error} />
          </details>
        )}
      </div>
    </>
  );
}

function Fact({ label, value }: { readonly label: string; readonly value: string }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}

function Json({ value }: { readonly value: unknown }) {
  return <pre>{JSON.stringify(value, null, 2)}</pre>;
}

function Attempts({ detail, seq }: { readonly detail: RunDetail; readonly seq: number }) {
  const failures = detail.attempts.filter((a) => a.seq === seq);
  if (failures.length === 0) return null;
  return (
    <>
      {failures.map((attempt) => (
        <div key={attempt.failure}>
          <p className="muted" style={{ margin: "8px 0 0" }}>
            Failed attempt {attempt.failure} · {new Date(attempt.finishedAt).toLocaleTimeString()}
          </p>
          <Json value={attempt.error} />
        </div>
      ))}
    </>
  );
}
