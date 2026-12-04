# dashboard

The run dashboard (PRD F16): an overview of the latest runs (counts, activity, status), runs newest first with filters, each run's timeline with every step's output, attempts and errors, cancel and replay buttons, and live updates while a run is in progress, model text included (F15).

```sh
make up && make dev     # Postgres and an engine on :7070
make dashboard          # http://127.0.0.1:3001
```

It talks to the engine from its server with `SPOOL_URL` (default `http://127.0.0.1:7070`) and `SPOOL_API_KEY` (default: `make dev`'s development key); the key never reaches the browser. Live updates come from the engine's run event stream (`/v1/runs/{id}/events`), proxied by `src/app/api/runs/[runId]/events/route.ts`.

There is no login: anyone who can reach the dashboard can cancel and replay runs. It listens on 127.0.0.1 only; put it behind your own authentication before exposing it.
