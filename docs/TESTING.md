# Testing

Every test runs against a real PostgreSQL 18 in a container (Testcontainers); nothing mocks the database. `make test` builds the engine and runs everything in about 10 s on a laptop once the image is pulled. `make chaos` runs only the fault-injection tests.

## Layers

| Layer      | Files                                               | What it proves                                                                                                                                                                                                                                                                                         |
| ---------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Pure logic | `engine/test/domain/`, `transport/protocol.test.ts` | JSON payload rules, run status transitions and HTTP version detection, property-based with fast-check                                                                                                                                                                                                  |
| Config     | `engine/test/config.test.ts`                        | Every setting, its default and its rejection rules; secrets never echoed                                                                                                                                                                                                                               |
| Store      | `engine/test/store/`                                | Constraints, indexes, claim and reaper queries with 32 concurrent claimers, outage classification                                                                                                                                                                                                      |
| Service    | `engine/test/services/`                             | Trigger transaction, idempotency races, a failure injected between writes; completion fencing on owner, attempt and expiry, zombies replaced by a newer claim, rollback when the run cannot succeed                                                                                                    |
| Transport  | `engine/test/transport/`                            | The API over real connections: Connect over HTTP/1.1 and HTTP/2, gRPC, gRPC-Web and plain `fetch` on one port; auth; load shedding with 429; validation and error mapping; hostile, malformed and fuzzed requests; 1,000 concurrent requests; shutdown with requests in flight over both HTTP versions |
| Loops      | `engine/test/loops/`                                | Background loops measure, survive failures and stop promptly; the reaper releases only expired leases, drains a backlog larger than one batch, and four reapers release each lease once                                                                                                                |
| Process    | `engine/test/engine/`                               | The compiled engine as a real process: bad config, auth, pool bound, SIGTERM with a request in flight, clean exit with no leaked timers or sockets, `make migrate` with only `DATABASE_URL`, and a crashed worker's run reaching another worker within lease + 1 s                                     |
| Chaos      | `*.stress.test.ts`                                  | Invariants while database connections are killed at random                                                                                                                                                                                                                                             |

## Chaos tests

`test/support/chaos.ts` terminates a random connection of the system under test every 5 ms with `pg_terminate_backend`, so statements and transactions fail mid-flight, including after a commit whose reply never arrives. Clients retry only connection-loss errors; any other error fails the test.

| Test                                | Invariant                         | What it checks                                                                                                                                         |
| ----------------------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Lease churn                         | 1 (one holder per lease), fencing | 16 claimers and 4 reapers race on 1 ms leases. Every fencing token goes to one owner; without faults, tokens are contiguous with no gaps               |
| Churn with killed connections       | Same                              | No token is held twice; no task is left with a half-set lease                                                                                          |
| 200 retried triggers, one key       | 8 (idempotency)                   | One run, one task, one key                                                                                                                             |
| 300 retried triggers, distinct keys | 3 (atomicity), 8                  | Exactly 300 runs, none lost or duplicated, no key without its run and task                                                                             |
| API during connection loss          | 5, 8                              | 200 keyed triggers over HTTP: every failure is `UNAVAILABLE`, nothing is logged as an error, and retries give exactly 200 runs                         |
| One lease, 16 completers            | 2 (fencing), 3 (atomicity)        | 40 runs, 16 concurrent completions each: exactly one applies per run, 600 are rejected and counted                                                     |
| Completions under lease churn       | 1, 2, 3                           | 16 workers on 1 ms (zombie) or 5 s leases and 4 reapers finish 150 runs; a database trigger ledger shows each run finished once, by its newest attempt |
| Same, with killed connections       | 2, 3, 5                           | The same ledger result while completions fail mid-flight, including after commit                                                                       |
| Reaper with killed connections      | 1, 5                              | 400 expired leases arriving in waves are each released exactly once; outages are logged as warnings, never errors                                      |
| Clock skew                          | 7 (database clock)                | A year of engine clock skew does not change lease expiry                                                                                               |

## Proving the tests

Each mechanism was removed in turn and the suite run to confirm a test fails. When one survived, either the test was strengthened or the mechanism was found to be redundant and deleted.

## Flakiness

Tests poll with deadlines instead of sleeping; the only timer paces the fault injector. `testTimeout` is 60 s so a slow CI runner does not cause false failures, while a hang still fails. Before each merge the full suite is run repeatedly, including in shuffled order under extra CPU load.
