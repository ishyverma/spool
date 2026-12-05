# Building a durable execution engine on Postgres, and trying to break it

An AI agent is a long program that calls slow, flaky, expensive things: models, search APIs, payment providers, people who take a day to click "approve". Run one as a normal process and every deploy, crash or out-of-memory kill throws away its progress, and often repeats an effect it already had: a second charge, a second email. Spool is a durable execution engine for that kind of program, built on nothing but PostgreSQL. This is how it works, what limited it at each stage, and what happened when I tried to break it.

Every number below comes from a committed run in [`bench/results/`](../bench/results/) or a chaos scenario anyone can rerun. All of it was measured on one laptop (Apple M3, 8 GiB, Postgres 18 in Docker Desktop), which matters for some results and is said where it does.

## The model: steps, not replay

A workflow is ordinary async code. Each unit of work goes through `ctx.step`:

```ts
const research = workflow("research", async (ctx, input: { topic: string }) => {
  const sources = await ctx.step("search", () => search(input.topic));
  // summarize() calls the model and returns { output, model, inputTokens, outputTokens }.
  const summary = await ctx.llm("summarize", (stream) => summarize(sources, stream));
  const approval = await ctx.waitForEvent("approval", { runId: ctx.runId }, { timeout: "1d" });
  if (approval === null) return { published: false };
  return ctx.step("publish", () => publish(summary, { idempotencyKey: ctx.idempotencyKey }));
});
```

When a step finishes, its output is recorded in a journal in the same transaction that moves the run on. If the worker dies, another worker starts the function from the top, and every recorded step returns its stored output without running. Spool memoizes steps instead of replaying arbitrary code deterministically, which keeps the programming model plain TypeScript (or Python) at the cost of asking you to put side effects inside steps.

The honest guarantee is **at-least-once execution with effectively-once effects**. A step that was running when its worker died runs again; there is no way around that without two-phase commit with the outside world. What Spool gives it is `ctx.idempotencyKey`, the same on every try of a step, so an API that deduplicates (as payment and email providers do) applies the effect once.

## Four mechanisms carry the correctness

1. **Claims with `FOR UPDATE SKIP LOCKED`.** Any number of engines claim work from one hot `tasks` table without blocking each other or double-claiming. Small by design: a task is deleted when its run finishes, so claims scan thousands of rows, not millions.
2. **Leases on the database clock.** A claimed task has an owner and an expiry set with Postgres's `now()`, never an engine's clock, so clock skew between machines cannot hand one run to two workers. Workers renew leases with heartbeats; a reaper returns expired ones to the queue.
3. **Fencing.** Every claim increments an attempt number. A completion is applied only if the owner and attempt still match, so a worker that was paused past its lease, and wakes up believing it still holds the run, is refused.
4. **One transaction per state change.** Recording a step and moving the run to its next state commit together, and no network call or user code ever runs inside a transaction.

The engine holds no state that Postgres does not have. That one rule is what makes killing it boring.

## What limited it, stage by stage

The first measured version sustained **484 steps/s**, with a median of 141 ms from trigger to start. I wrote the PRD's targets down before measuring anything (2,000 steps/s; start p50 under 10 ms and p99 under 50 ms at half load), then changed one thing at a time and measured each change on its own commit ([BENCHMARKS.md](BENCHMARKS.md)).

| Change                                  | Sustained steps/s | Start p50 / p99 at 50% load | What limited it next                                           |
| --------------------------------------- | ----------------: | --------------------------- | -------------------------------------------------------------- |
| Baseline                                |               484 | 141 / 255 ms                | one request at a time per worker stream                        |
| Answer a stream's requests concurrently |             1,946 | 45 / 102 ms                 | five statements and a commit per step, through ten connections |
| Group commit of step reports            |             7,914 | 39 / 108 ms                 | the engine's one JavaScript thread                             |
| LISTEN/NOTIFY wake-ups                  |         **9,907** | **5.1 / 10.2 ms**           | the engine process, at 83% of a core                           |

Two of these surprised me.

The first diagnosis was wrong in an instructive way. At the baseline's limit, turning off `synchronous_commit` made the failing load sustainable, so I concluded the engine was bound by WAL flushes. It was only half true: the engine answered each worker's requests one at a time, so four workers meant at most four step transactions in flight, and anything that shortened a transaction raised the ceiling. Answering requests concurrently gave 4× before any batching.

Group commit then gave another 4×: step reports from all worker streams share transactions of up to 100, each a handful of set-based statements whatever the batch size. The 250 ms poll still set the latency floor, until tasks that became claimable notified their queue and woke one idle stream.

## What the soak found

A long run at steady load found two real defects that short benchmarks never showed, both by sampling `pg_stat_activity` with `pg_blocking_pids` while it ran:

- The LISTEN/NOTIFY triggers notified inside each transaction, and a notifying commit holds one database-wide lock until its flush, so commits queued single file behind the disk. The engine now notifies after the commit.
- Heartbeats renewed a worker's leases in a different lock order than step-report batches took them. The Postgres log showed four deadlocks in four minutes, each costing the one-second `deadlock_timeout`. Heartbeats now lock in id order.

With both fixed, 7.5 minutes at 50% load showed no throughput decay: the hot `tasks` table stayed under 23 MiB while the history grew 14×, with autovacuum keeping up. The PRD's soak is 60 minutes at 70%; on this 8 GiB laptop a 30-minute run at 70% was stopped by the low-memory killer, so the full soak is still to do on a machine that does not swap.

## Trying to break it

Benchmarks say how fast; they say nothing about whether the answers are right. The claim that matters, "no lost steps and no duplicate effects", needs a checker that does not trust Spool. Every chaos workflow writes each step's effect to a separate **ledger** service under `ctx.idempotencyKey`, the way a payment provider would see it. After each scenario a checker compares the ledger with Spool's database: every run succeeded once with the right output, its journal is exactly what its input implies, each step's effect is in the ledger exactly once, and no effect belongs to no step.

| Fault                                                             | How                                                            | Result                                                                                |
| ----------------------------------------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `kill -9` a random worker every 2 s                               | the harness kills and replaces SDK worker processes            | 6–7 kills per CI run with 0 violations; the 1,000-kill run is part of the nightly job |
| `kill -9` an engine replica                                       | three engines behind a round-robin proxy; one killed every 2 s | 30 kills, 372 runs: 0 violations; held runs moved again within 1.23 s (bound 2.15 s)  |
| A worker paused past its lease, then resumed                      | `SIGSTOP` / `SIGCONT`, as `docker pause` does                  | its late work is refused by fencing; the ledger applies its step once                 |
| 500 ms latency, 5% loss, resets                                   | a fault-injecting TCP proxy between workers and engine         | 175 → 4.3 steps/s; 48 runs, 192 effects correct; every cut-off request resent         |
| Postgres restarted mid-load                                       | `docker restart -t 0`: stopped at once, back by crash recovery | 10 restarts: 6,441 committed steps checked, 0 lost; steps again within 45 ms          |
| 100 triggers with one idempotency key, an engine killed mid-burst | three engines, failed triggers resent with the same key        | one run and one task per key; every answer the same run id                            |

The short version of all six runs in CI on every push, in under three minutes; the full version runs nightly.

Each test was checked by breaking the mechanism it protects and watching it fail. That step mattered more than I expected, because several first drafts of these tests passed for the wrong reason:

- The engine-kill test first asserted that killed engines' runs were taken over within the lease plus a second. On my laptop that happened; in CI every worker reconnected through another engine before its lease ran out, so no takeover ever happened and the test timed out waiting for one. Each engine now also has a worker pinned to it that cannot reconnect elsewhere, so every kill forces a real takeover.
- The network-fault test's first version passed with the SDK's resend logic removed: a run whose report was lost was simply abandoned and retried after its lease, which is correct, just slow. It now resets connections only on chunks the worker sends, so each reset cuts off a request in flight, and it fails when a worker gives up a request instead of resending it.
- A first network-fault run showed a storm of connection resets after a single injected one. It was the harness: it stopped the engine and the workers together, and draining workers reconnected to a closed port.

And the chaos suite found real bugs in Spool's dependencies and in Spool:

- **The Postgres driver.** Killing database connections mid-flight crashed postgres.js 3.x with an uncaught error, left queries pending forever, and ran later statements of a transaction outside it. Spool moved to 4.x, where those are fixed.
- **Lost events.** Starting a wait and sending its event at the same moment let both transactions miss each other: a test without the fix lost 185 to 189 events in 200 races. Both now take one advisory lock per event name.
- **A false lease loss.** A heartbeat answered while a run's completion was in flight reported the lease lost, though the completion had committed: the engine answers a stream's requests concurrently, and the completion is what deleted the task. Found as a flaky test under load; proven by a scripted engine that answers the heartbeat first.

## What it does not do, and what is not proven

- **Not exactly-once.** A step can run twice; only its effects are deduplicated, and only through APIs that honour idempotency keys.
- **Scale-out is not measured.** On one laptop, two engines gave 1.12× and four gave less, because everything shares eight cores and group commit batches thinner per engine. The PRD's scale-out claim needs engines on separate machines.
- **Laptop numbers.** Every figure here is from one laptop with Postgres in Docker Desktop. They compare with each other, not with servers.
- **One API key.** Tenants are labels for fairness and limits, not security boundaries.

The full list is under "Not verified" in [PROGRESS.md](PROGRESS.md).

## Try it

```sh
git clone https://github.com/ishyverma/spool && cd spool
make up && make demo       # a run survives kill -9 of its worker, checked against the database
make chaos-ci              # the six chaos scenarios at CI length
```

The design document is [SPOOL_PRD.md](../SPOOL_PRD.md); every decision, with the alternatives rejected, is in [DECISIONS.md](DECISIONS.md).
