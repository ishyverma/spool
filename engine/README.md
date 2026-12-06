# spool-engine

The engine of [Spool](https://github.com/ishyverma/spool): durable execution for AI agents on plain Postgres. It is a stateless server. Run one or many against one PostgreSQL database, and workers built with the SDK (`npm install spool-sdk`, `pip install spool-sdk`) connect to it.

```sh
export DATABASE_URL=postgres://spool:spool@127.0.0.1:5432/spool
export SPOOL_API_KEY=$(openssl rand -hex 32)   # at least 32 characters
npx spool-engine                                # http://127.0.0.1:7070
```

It applies its migrations on start. One port serves HTTP/1.1 JSON, HTTP/2, gRPC and gRPC-Web, Prometheus metrics at `/metrics`, and live run events at `/v1/runs/{id}/events`. It stops gracefully on `SIGTERM`. Node 24 or later.

The architecture, the internals, every setting and the API are in the [main README](https://github.com/ishyverma/spool#readme).
