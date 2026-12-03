# deploy

Local and deployment configuration.

- `compose.yaml`: Postgres for development (`make up`), and the engine under the `quickstart` profile (`make quickstart`).
- `Dockerfile`: the engine image, built from the repository root (`docker build -f deploy/Dockerfile .`). Multi-stage, production dependencies only, runs as the unprivileged `node` user; configure it with the variables in the main README.
