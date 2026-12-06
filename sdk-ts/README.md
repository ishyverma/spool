# spool-sdk

TypeScript SDK for [Spool](https://github.com/ishyverma/spool), durable execution for AI agents on plain Postgres. Steps are recorded as they finish, so a run survives any worker or engine crash and resumes from its last recorded step.

```sh
npm install spool-sdk        # Node 24+
npx spool-engine             # the engine, with DATABASE_URL and SPOOL_API_KEY set
```

```ts
import { Worker, workflow } from "spool-sdk";

const research = workflow("research-agent", async (ctx, input: { topic: string }) => {
  const plan = await ctx.step("plan", () => llm.plan(input.topic));
  const notes = await ctx.step("search", () => web.search(plan.query, { signal: ctx.signal }));
  return ctx.step("write", () => llm.write(notes));
});

const worker = new Worker({
  url: "http://127.0.0.1:7070",
  apiKey: process.env.SPOOL_API_KEY!,
  workflows: [research],
  concurrency: 10,
});
worker.start();
process.on("SIGTERM", () => void worker.stop());
```

## How a run executes

A workflow function runs from the top on every attempt. Each `ctx.step(name, fn)` takes the next position in the run:

- If the engine has already recorded a step at that position, the step returns the stored output and `fn` is not called. The name must match, or the run stops with `StepMismatchError`: the code changed while the run was in flight.
- Otherwise `fn` runs, its output is recorded, and the step returns once the engine has acknowledged it.

So put everything that has an effect or costs money inside a step, keep step names stable, and await each step before starting the next. Outputs are stored as JSON and returned in that form on the first run too, so a `Date` comes back as a string every time.

Execution is at least once: if a worker dies after a step ran but before it was recorded, the next attempt runs it again.

## When things go wrong

| Situation                                         | What the worker does                                                                                                                                                            |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The connection to the engine drops                | Runs keep going; reports wait and are resent on the next connection. Reconnects with full-jitter backoff                                                                        |
| The lease is lost (worker stalled, run reclaimed) | `ctx.signal` aborts and the run stops before its next step. Another worker continues it from the journal                                                                        |
| A step was renamed or reordered mid-run           | The run stops with an error log before anything runs                                                                                                                            |
| A step throws                                     | The failure is recorded and the run stops here; the engine runs it again from that step after a growing random delay, up to `maxAttempts` times (default 3), then fails the run |
| A step throws `NonRetryableError`                 | The run fails at once                                                                                                                                                           |
| Workflow code throws outside any step             | Treated as a failure of the next step                                                                                                                                           |
| `stop()`                                          | No new work; running runs finish (up to `drainTimeoutMs`, 30 s by default), then the stream closes                                                                              |

## Side effects that must happen once

A step can run more than once: after a failure, or when its worker dies before the step is recorded. Give anything with an external effect the step's idempotency key, which is the same on every try of that step:

```ts
await ctx.step("charge", () =>
  stripe.paymentIntents.create(
    { amount: 4200, currency: "usd", customer },
    { idempotencyKey: ctx.idempotencyKey },
  ),
);
```

`ctx.idempotencyKey` is `${runId}:${position}` and can only be read inside a step function.

## Model calls

Wrap a call to a model in `ctx.llm` and return its answer with the model's name and token counts. It is a step (run once, replayed from the journal, retried on failure), and the engine also records the model, tokens, latency and cost, priced from its `SPOOL_LLM_PRICES` table:

```ts
const plan = await ctx.llm("plan", async () => {
  const message = await anthropic.messages.create({
    model: "claude-sonnet-5-5",
    max_tokens: 1024,
    messages: [{ role: "user", content: `Plan research on ${input.topic}` }],
  });
  return {
    output: message.content,
    model: message.model,
    inputTokens: message.usage.input_tokens,
    outputTokens: message.usage.output_tokens,
  };
});
```

A replay returns the stored answer without calling the model again, so a recorded call is never paid for twice. A call that throws is retried like any step and records no usage; usage that is not a model name and two whole token counts fails the step for good, because it is a bug in the function.

### Rate limits

Give a step or model call a `rateLimit` key to keep it within a provider's limit, set on the engine with `LimitsService.SetRateLimit` (for 500 requests a minute: capacity 500, refill 500/60 per second):

```ts
const answer = await ctx.llm("answer", callModel, { rateLimit: "anthropic" });
```

Before the call first runs, the engine takes a token from the key's bucket and records that as its own step, `(rate:anthropic)`, just before this one. If no token is due yet, the run stops on this worker without holding it and resumes, already holding its reserved token, once it is due. A replay or retry never takes a second token. A key with no limit set does not limit.

## Sleeping and waiting for events

A run can pause for minutes or months without holding a worker, a lease or a connection:

```ts
await ctx.sleep("24h"); // or milliseconds; at most 365 days

const answer = await ctx.waitForEvent<{ approved: boolean }>(
  "approval",
  { runId: ctx.runId }, // an event matches when its payload contains this object
  { timeout: "7d" },
);
if (answer === null) return { status: "expired" }; // no event before the timeout
```

Both stop the run on this worker (by throwing `RunSleepingError` or `RunWaitingError`, which you should let propagate); the engine queues it again when the time passes or the event arrives, and any worker replays it to that point and goes on. Send events with `RunService.SendEvent`, for example from a webhook:

```sh
curl -H 'content-type: application/json' -H "authorization: Bearer $SPOOL_API_KEY" \
  -d '{"tenantId":"acme","name":"approval","payload":{"runId":"01a2…","approved":true}}' \
  http://127.0.0.1:7070/spool.v1.RunService/SendEvent
# {"eventId":"42","resumed":1}
```

An event that arrives after the run started but before it reaches the wait is not lost: the wait takes it at once. Each run receives a given event at most once. Event payloads are JSON objects of at most 256 KiB.

## Retries

```ts
import { NonRetryableError } from "spool-sdk";

const answer = await ctx.step("call-model", () => llm.complete(prompt), { maxAttempts: 5 });

await ctx.step("validate", () => {
  if (plan.queries.length === 0) throw new NonRetryableError("the plan has no queries");
});
```

The engine keeps every failed attempt with its error's class and message (never the stack). A step that succeeds starts the count over for the next one.

## Options

| Option           | Default                 | Meaning                                                   |
| ---------------- | ----------------------- | --------------------------------------------------------- |
| `url`, `apiKey`  | required                | The engine and its API key; or pass `transport` instead   |
| `workflows`      | required                | The workflows this worker runs                            |
| `concurrency`    | 10                      | Runs at once; the engine never sends more                 |
| `queue`          | `default`               | Queue to take work from                                   |
| `workerId`       | host, pid and a suffix  | Lease holder name, stable across reconnects               |
| `logger`         | warnings to the console | Anything with pino's `debug/info/warn/error(fields, msg)` |
| `backoff`        | 100 ms base, 5 s cap    | Reconnect and resend delays                               |
| `drainTimeoutMs` | 30000                   | How long `stop()` waits for running runs                  |
