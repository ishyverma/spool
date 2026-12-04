# events: 32 senders: one-name: 898 events/s, p50 35.0 ms, p99 51.3 ms; name-per-sender: 2886 events/s, p50 10.7 ms, p99 18.6 ms; one name gets 31% of the spread rate

Commit `73e89f7977dc`, 2026-12-04T08:12:53.741Z.
Apple M3, 8 cores, 8 GiB, darwin 27.2.0 arm64; Node v24.22.2; PostgreSQL 18.7 (Debian 18.7-1.pgdg13+5).

8 GiB laptop, everything on one machine; run 2 of 3

SendEvent with no runs waiting, 32 closed-loop senders for 15 s per naming, one engine. Latency is each send's round trip as its sender saw it.

| Naming | Events/s | p50 ms | p95 ms | p99 ms | max ms | Answered | Stored | Failed |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| one-name | 898 | 35.0 | 43.3 | 51.3 | 92.5 | 13509 | 13509 | 0 |
| name-per-sender | 2886 | 10.7 | 14.5 | 18.6 | 52.3 | 43323 | 43323 | 0 |
