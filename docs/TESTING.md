# Testing

Every test runs against a real PostgreSQL 18 in a container (Testcontainers); nothing mocks the database. `make test` builds the engine and runs everything, about 8 s on a laptop after the image is pulled.

## Layers

| Layer      | Files                             | What it proves                                                                                                                                             |
| ---------- | --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pure logic | `engine/test/domain/`             | JSON payload rules, property-based with fast-check (1,000 generated cases per run)                                                                         |
| Store      | `engine/test/store/*.test.ts`     | Constraints, indexes, claim and reaper queries, 32 concurrent claimers                                                                                     |
| Service    | `engine/test/services/*.test.ts`  | Trigger transaction, idempotency races, a failure injected between writes                                                                                  |
| Transport  | `engine/test/transport/*.test.ts` | The API over real HTTP/2: validation, error mapping, hostile and malformed requests, fuzzing, 1,000 concurrent requests, shutdown with a request in flight |
| Chaos      | `*.stress.test.ts`                | Invariants while database connections are killed at random                                                                                                 |

## Chaos tests

`test/support/chaos.ts` terminates a random connection of the system under test every 5 ms with `pg_terminate_backend`, so statements and transactions fail mid-flight, including after a commit whose reply never arrives. Clients retry only connection-loss errors; any other error fails the test.

| Test                                | Invariant                         | What it checks                                                                                                                           |
| ----------------------------------- | --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Lease churn                         | 1 (one holder per lease), fencing | 16 claimers and 4 reapers race on 1 ms leases. Every fencing token goes to one owner; without faults, tokens are contiguous with no gaps |
| Churn with killed connections       | Same                              | No token is held twice; no task is left with a half-set lease                                                                            |
| 200 retried triggers, one key       | 8 (idempotency)                   | One run, one task, one key                                                                                                               |
| 300 retried triggers, distinct keys | 3 (atomicity), 8                  | Exactly 300 runs, none lost or duplicated, no key without its run and task                                                               |
| Clock skew                          | 7 (database clock)                | A year of engine clock skew does not change lease expiry                                                                                 |

## Proving the tests

Each mechanism was removed in turn and the suite run to confirm a test fails. When one survived, either the test was strengthened or the mechanism was found to be redundant and deleted.

## Flakiness

Before merging this suite: 20 consecutive full runs and 5 runs in shuffled order under extra CPU load, all passing with no unhandled errors. Tests poll with deadlines instead of sleeping; the only timer paces the fault injector. `testTimeout` is 60 s so a slow CI runner does not cause false failures, while a hang still fails.
