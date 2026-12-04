# events: 32 senders: one-name: 950 events/s, p50 32.8 ms, p99 49.8 ms; name-per-sender: 2963 events/s, p50 10.5 ms, p99 17.4 ms; one name gets 32% of the spread rate

Commit `73e89f7977dc`, 2026-12-04T08:13:27.745Z.
Apple M3, 8 cores, 8 GiB, darwin 27.2.0 arm64; Node v24.22.2; PostgreSQL 18.7 (Debian 18.7-1.pgdg13+5).

8 GiB laptop, everything on one machine; run 3 of 3

SendEvent with no runs waiting, 32 closed-loop senders for 15 s per naming, one engine. Latency is each send's round trip as its sender saw it.

| Naming | Events/s | p50 ms | p95 ms | p99 ms | max ms | Answered | Stored | Failed |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| one-name | 950 | 32.8 | 41.5 | 49.8 | 96.9 | 14273 | 14273 | 0 |
| name-per-sender | 2963 | 10.5 | 13.8 | 17.4 | 52.3 | 44491 | 44491 | 0 |
