# events: 32 senders: one-name: 919 events/s, p50 34.3 ms, p99 47.8 ms; name-per-sender: 2948 events/s, p50 10.5 ms, p99 17.8 ms; one name gets 31% of the spread rate

Commit `73e89f7977dc`, 2026-12-04T08:12:19.335Z.
Apple M3, 8 cores, 8 GiB, darwin 27.2.0 arm64; Node v24.22.2; PostgreSQL 18.7 (Debian 18.7-1.pgdg13+5).

8 GiB laptop, everything on one machine; run 1 of 3

SendEvent with no runs waiting, 32 closed-loop senders for 15 s per naming, one engine. Latency is each send's round trip as its sender saw it.

| Naming | Events/s | p50 ms | p95 ms | p99 ms | max ms | Answered | Stored | Failed |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| one-name | 919 | 34.3 | 42.3 | 47.8 | 85.5 | 13818 | 13818 | 0 |
| name-per-sender | 2948 | 10.5 | 14.0 | 17.8 | 60.7 | 44248 | 44248 | 0 |
