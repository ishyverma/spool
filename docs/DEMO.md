# Demo video script (2 minutes)

The PRD's launch demo: start long runs, kill workers on screen, and watch every run finish with no duplicate effect in the ledger. Everything here is a command in this repository; nothing is staged.

## Setup (before recording)

Three terminals side by side and a browser.

```sh
make install && make up        # Postgres in Docker, migrated
make dev                       # terminal 1: an engine on :7070 with the development key
make dashboard                 # terminal 2: http://127.0.0.1:3001, open in the browser
make build && pnpm --filter @spool/chaos build
```

Use a database with nothing else in it, so the dashboard shows only the demo's runs.

## Script

**0:00–0:15. The claim.** Browser on the dashboard overview. Say: "Spool runs AI agents durably on plain Postgres. Each step is recorded; if a worker dies, another one picks the run up and recorded steps don't run again. Let's kill some workers."

**0:15–0:45. One run, one kill.** Terminal 3:

```sh
make demo
```

It triggers a three-step run, kills its worker with `SIGKILL` in the middle of the second step, and starts another. Point at three lines as they appear: `kill -9 worker-a in the middle of "summarize"`, `fetch-sources returned from the journal, not executed`, and `duplicate key, not applied again`. Say: "The interrupted step ran again, at least once, but its paid API call happened once, because both tries sent the same idempotency key."

**0:45–1:30. Twenty 20-step runs, a kill every 1.5 s.** Terminal 3:

```sh
DATABASE_URL=postgres://spool:spool@127.0.0.1:5432/spool \
CHAOS_RUNS=20 CHAOS_STEPS=20 CHAOS_STEP_MIN_MS=200 CHAOS_STEP_MAX_MS=600 \
CHAOS_KILL_EVERY_MS=1500 CHAOS_SLEEP_MS=300 \
pnpm --filter @spool/chaos scenario worker-kill
```

Switch to the browser: the runs page fills with `chaos` runs. Open one in progress: its timeline grows step by step, and its attempts count rises each time its worker is killed. Say: "Three workers, one killed at random every one and a half seconds and replaced. Each run's steps keep going from where the journal says."

**1:30–1:50. The checker.** Back to terminal 3 as it ends. It prints the summary (kills, steps replayed from the journal, effect attempts absorbed by the ledger) and `✓ no violations`. Say: "A separate ledger saw every step's effect exactly once. The checker compares it against Spool's database: no lost step, no duplicate effect."

**1:50–2:00. Where to look.** The README: the chaos badge, and the table of faults (engine kills, Postgres restarts, network faults, zombie workers) that run in CI on every push and in full every night.

## After recording

Stop with Ctrl+C in terminals 1 and 2, then `make down`.
