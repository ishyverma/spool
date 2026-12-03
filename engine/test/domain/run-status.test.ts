import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  canTransition,
  isTerminal,
  RUN_STATUSES,
  statusesThatCanBecome,
  type RunStatus,
} from "../../src/domain/run-status.js";

const status = fc.constantFrom(...RUN_STATUSES);

function reachableFrom(start: RunStatus): Set<RunStatus> {
  const seen = new Set<RunStatus>([start]);
  const pending = [start];
  for (let from = pending.pop(); from !== undefined; from = pending.pop()) {
    for (const to of RUN_STATUSES) {
      if (canTransition(from, to) && !seen.has(to)) {
        seen.add(to);
        pending.push(to);
      }
    }
  }
  return seen;
}

describe("run status transitions", () => {
  it("never leave a terminal status", () => {
    fc.assert(
      fc.property(status, status, (from, to) => {
        if (isTerminal(from)) expect(canTransition(from, to)).toBe(false);
      }),
    );
  });

  it("never stay in place, so every UPDATE they guard changes something", () => {
    for (const s of RUN_STATUSES) expect(canTransition(s, s)).toBe(false);
  });

  it("can reach every status from queued", () => {
    expect(reachableFrom("queued")).toEqual(new Set(RUN_STATUSES));
  });

  it("can finish from every non-terminal status", () => {
    for (const s of RUN_STATUSES.filter((s) => !isTerminal(s))) {
      expect(reachableFrom(s).has("succeeded") || reachableFrom(s).has("cancelled")).toBe(true);
    }
  });

  it("let a queued or running run succeed, and nothing else", () => {
    expect(statusesThatCanBecome("succeeded")).toEqual(["queued", "running"]);
  });

  it("let a queued or running run park, and only a parked run be queued again", () => {
    expect(statusesThatCanBecome("sleeping")).toEqual(["queued", "running"]);
    expect(statusesThatCanBecome("waiting")).toEqual(["queued", "running"]);
    expect(statusesThatCanBecome("queued")).toEqual(["sleeping", "waiting"]);
  });

  it("agree with statusesThatCanBecome for every pair", () => {
    fc.assert(
      fc.property(status, status, (from, to) => {
        expect(statusesThatCanBecome(to).includes(from)).toBe(canTransition(from, to));
      }),
    );
  });
});
