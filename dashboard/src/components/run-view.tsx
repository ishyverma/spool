"use client";

import {
  ChartGantt,
  ChevronRight,
  CircleX,
  Layers,
  RotateCcw,
  Sparkles,
  TriangleAlert,
} from "lucide-react";
import Link from "next/link";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { cancel, replay } from "@/app/runs/[runId]/actions";
import { runDetailSchema, type RunDetail } from "@/lib/schema";
import { formatDuration, layoutTimeline } from "@/lib/timeline";
import { StatusBadge } from "./status-badge";
import { Topbar } from "./topbar";

const FINISHED = new Set(["succeeded", "failed", "cancelled"]);
const ICON = { size: 16, strokeWidth: 1.5, nonScalingStroke: true } as const;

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
  const retrying = detail.attempts.some((a) => a.seq === nextSeq);

  return (
    <>
      <Topbar
        crumbs={[
          { label: "Spool", href: "/" },
          { label: "Runs", href: "/runs" },
          { label: `${run.runId.slice(0, 8)}…` },
        ]}
      />
      <div className="heading">
        <div>
          <p className="eyebrow">
            {run.workflow} · {run.tenantId}
          </p>
          <h1 className="actions">
            <span className="mono" style={{ fontSize: 22 }}>
              {run.runId}
            </span>
          </h1>
          <p className="subtitle actions">
            <StatusBadge status={run.status} pill />
            <span>
              {detail.steps.length} {detail.steps.length === 1 ? "step" : "steps"} recorded ·{" "}
              {formatDuration(timeline.spanMs)}
            </span>
          </p>
        </div>
        <div className="actions">
          {!finished && (
            <form action={cancel}>
              <input type="hidden" name="runId" value={run.runId} />
              <button type="submit" className="button danger">
                <CircleX {...ICON} /> Cancel run
              </button>
            </form>
          )}
          {finished && (
            <form action={replay} className="actions">
              <input type="hidden" name="runId" value={run.runId} />
              <select
                name="fromSeq"
                aria-label="Replay from step"
                defaultValue={String(nextSeq > 0 ? nextSeq - 1 : 0)}
              >
                {Array.from({ length: nextSeq + 1 }, (_, seq) => (
                  <option key={seq} value={seq}>
                    {seq < nextSeq
                      ? `From step ${String(seq)}: ${detail.steps[seq]?.name ?? ""}`
                      : "After the last step"}
                  </option>
                ))}
              </select>
              <button type="submit" className="button primary">
                <RotateCcw {...ICON} /> Replay
              </button>
            </form>
          )}
        </div>
      </div>

      {detail.error !== undefined && run.status === "failed" && (
        <div className="callout">
          <TriangleAlert {...ICON} />
          {describeError(detail.error)}
        </div>
      )}

      <section className="panel" style={{ marginBottom: 16 }}>
        <dl className="facts">
          <Fact label="Queue" value={run.queue ?? "default"} />
          <Fact label="Created" value={new Date(run.createdAt).toLocaleString()} />
          <Fact label="Updated" value={new Date(run.updatedAt).toLocaleString()} />
          <Fact label="Failed attempts" value={String(detail.attempts.length)} />
          {run.concurrencyKey !== undefined && (
            <Fact label="Concurrency key" value={run.concurrencyKey} />
          )}
          {run.replayOf !== undefined && (
            <Fact
              label="Replay of"
              value={
                <Link className="row-link mono" href={`/runs/${run.replayOf}`}>
                  {run.replayOf.slice(0, 8)}… from step {run.replayFrom}
                </Link>
              }
            />
          )}
          {detail.wait !== undefined && (
            <Fact
              label={
                detail.wait.kind === "sleep"
                  ? "Sleeping until"
                  : `Waiting for “${detail.wait.eventName ?? ""}”`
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
      </section>

      <section className="panel" style={{ marginBottom: 16 }}>
        <div className="panel-head">
          <div>
            <h2 className="panel-title">
              <ChartGantt {...ICON} /> Timeline
            </h2>
            <p className="panel-sub">Every attempt of every step, in the run’s own time.</p>
          </div>
          <div className="legend">
            <span>
              <span className="dot" style={{ color: "var(--ink)" }} /> Step
            </span>
            <span>
              <span className="dot" style={{ color: "var(--llm)" }} /> Model call
            </span>
            <span>
              <span className="dot" style={{ color: "var(--warn)" }} /> Parked
            </span>
            <span>
              <span className="dot" style={{ color: "var(--accent)" }} /> Failed try
            </span>
          </div>
        </div>
        <div className="panel-body timeline">
          {timeline.bars.map((bar) => (
            <div className="lane" key={bar.key}>
              <span className="lane-name">
                <span className="seq num">{bar.seq}</span>
                <span title={bar.name}>{bar.name}</span>
              </span>
              <div className="track">
                <div
                  className={`bar bar-${bar.kind}`}
                  style={{ left: `${String(bar.left)}%`, width: `${String(bar.width)}%` }}
                  title={`${bar.failed ? "failed attempt" : bar.kind} · ${formatDuration(bar.endMs - bar.startMs)}`}
                />
              </div>
              <span className="duration num">{formatDuration(bar.endMs - bar.startMs)}</span>
            </div>
          ))}
          {timeline.bars.length === 0 && <p className="empty">No steps yet.</p>}
        </div>
      </section>

      <section className="panel">
        <div className="panel-head">
          <div>
            <h2 className="panel-title">
              <Layers {...ICON} /> Steps
            </h2>
            <p className="panel-sub">What each step returned, and every failed attempt.</p>
          </div>
        </div>
        <div className="steps" style={{ paddingTop: 14 }}>
          <Step title="Input" tag="run input">
            <Json value={detail.input} />
          </Step>
          {detail.steps.map((step) => (
            <Step
              key={step.seq}
              seq={step.seq}
              title={step.name}
              tag={step.kind}
              extra={
                <>
                  {step.attempts > 1 && <span className="tag">{step.attempts} tries</span>}
                  {step.llm !== undefined && (
                    <span className="tag num">
                      <Sparkles size={12} strokeWidth={1.5} nonScalingStroke /> {step.llm.model} ·{" "}
                      {step.llm.inputTokens} in / {step.llm.outputTokens} out
                      {step.llm.costUsd === undefined ? "" : ` · $${step.llm.costUsd.toFixed(4)}`}
                    </span>
                  )}
                </>
              }
            >
              <Json value={step.output ?? null} />
              <Attempts detail={detail} seq={step.seq} />
            </Step>
          ))}
          {!finished && (
            <Step
              seq={nextSeq}
              title={retrying ? "Retrying" : "Next step"}
              tag={retrying ? "backing off" : "in progress"}
              open
            >
              {live[nextSeq] !== undefined ? (
                <pre className="live-text">{live[nextSeq]}</pre>
              ) : (
                <p className="muted" style={{ margin: 0 }}>
                  Waiting for the worker to record it.
                </p>
              )}
              <Attempts detail={detail} seq={nextSeq} />
            </Step>
          )}
          {detail.output !== undefined && (
            <Step title="Output" tag="run output" open>
              <Json value={detail.output} />
            </Step>
          )}
          {detail.error !== undefined && (
            <Step title="Error" tag="why it failed" open>
              <Json value={detail.error} />
            </Step>
          )}
        </div>
      </section>
    </>
  );
}

function describeError(error: unknown): string {
  if (typeof error !== "object" || error === null) return "The run failed.";
  const reason = "reason" in error ? String(error.reason).replaceAll("_", " ") : "failed";
  const step =
    "step" in error && typeof error.step === "object" && error.step !== null && "name" in error.step
      ? ` at “${String(error.step.name)}”`
      : "";
  return `The run failed${step}: ${reason}.`;
}

function Fact({ label, value }: { readonly label: string; readonly value: ReactNode }) {
  return (
    <div className="fact">
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}

function Step({
  seq,
  title,
  tag,
  extra,
  open = false,
  children,
}: {
  readonly seq?: number;
  readonly title: string;
  readonly tag: string;
  readonly extra?: ReactNode;
  readonly open?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <details className="step" open={open}>
      <summary>
        {seq !== undefined && <span className="seq num">{seq}</span>}
        <strong>{title}</strong>
        <span className="tag">{tag}</span>
        {extra}
        <ChevronRight className="chevron" {...ICON} />
      </summary>
      <div className="step-body">{children}</div>
    </details>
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
        <div className="attempt" key={attempt.failure}>
          <p>
            <CircleX size={14} strokeWidth={1.5} nonScalingStroke /> Failed attempt{" "}
            {attempt.failure} · {new Date(attempt.finishedAt).toLocaleTimeString()}
          </p>
          <Json value={attempt.error} />
        </div>
      ))}
    </>
  );
}
