# Research agent on Spool

A small LangGraph-style agent that runs as a durable Spool workflow. It researches a topic with a tool loop, waits for a human to approve its report, and publishes it once:

```text
agent ──tool_use──▶ tools ──▶ agent          model turns: ctx.llm, tool calls: ctx.step
agent ──done──▶ review ──approved──▶ publish  review: ctx.waitForEvent, publish: ctx.step
                       ──rejected / expired──▶ end
```

[`src/graph.ts`](src/graph.ts) is a generic state-graph runner (nodes, edges, a step limit) with no durable state of its own: every model call, tool call and decision happens in a Spool step, so a run killed anywhere replays to the same point on another worker without repeating a recorded model call, tool call or publication. [`src/agent.ts`](src/agent.ts) is the graph.

## Run it

```sh
make up && make dev                       # Postgres and the engine (terminal 1)
SPOOL_API_KEY=… make agent                # the agent's worker (terminal 2)

curl -H 'content-type: application/json' -H "authorization: Bearer $SPOOL_API_KEY" \
  -d '{"tenantId":"t","workflow":"research-agent","input":{"topic":"fencing tokens and leases"}}' \
  http://127.0.0.1:7070/spool.v1.RunService/TriggerRun
# the run reaches "waiting"; approve it:
curl -H 'content-type: application/json' -H "authorization: Bearer $SPOOL_API_KEY" \
  -d '{"tenantId":"t","name":"report-approval","payload":{"runId":"<runId>","approved":true}}' \
  http://127.0.0.1:7070/spool.v1.RunService/SendEvent
```

The report lands in `reports/<runId>_4.md`. Kill the worker with `kill -9` at any point and start it again: the run carries on from its last recorded step.

| Variable                 | Default    | Meaning                                                                           |
| ------------------------ | ---------- | --------------------------------------------------------------------------------- |
| `AGENT_MODEL`            | `scripted` | `scripted`: a deterministic stand-in, free and offline; `claude`: Claude Opus 5.5 |
| `AGENT_REPORT_DIR`       | `reports`  | Where approved reports are written, one file per idempotency key                  |
| `AGENT_APPROVAL_TIMEOUT` | `24h`      | How long a report waits for review before it expires unpublished                  |

For `AGENT_MODEL=claude`, sign in with `ant auth login` (or set `ANTHROPIC_API_KEY`). Requests use `claude-opus-5-5` with server-side refusal fallbacks (`fallbacks: "default"`), so a declined request is retried on Anthropic's recommended fallback model; the model that answered is what Spool records. Set `SPOOL_LLM_PRICES` on the engine to record costs, for example `{"claude-opus-5-5":{"input":4,"output":20}}`.

The search tool reads a small built-in set of notes, so the agent needs no web access; swap in a real search behind the same tool to make it a web researcher.
