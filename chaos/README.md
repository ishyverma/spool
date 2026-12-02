# chaos

Failure demonstrations and, from M3, the correctness checker.

- `src/kill-demo/`: the M2 demo. `make demo` (after `make up`) kills a worker with `SIGKILL` in the middle of a step and shows another worker resume the run from the journal, then checks the result. `test/kill-demo.test.ts` runs it in CI.
