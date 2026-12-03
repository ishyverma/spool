import { describe, expect, it } from "vitest";
import { OverloadedError } from "../../src/domain/errors.js";
import { AdmissionControl } from "../../src/services/admission.js";

const control = () => new AdmissionControl({ maxQueueDepth: 100, retryAfterSeconds: 3 });

describe("admission control", () => {
  it("admits every tenant while the queue is below its limit", () => {
    const admission = control();
    admission.record(99);

    expect(() => {
      admission.check("anyone");
    }).not.toThrow();
  });

  it("once full, sheds the tenant holding the queue and admits the ones that hold little", () => {
    const admission = control();
    admission.record(
      100,
      new Map([
        ["noisy", 97],
        ["small", 3],
      ]),
    );

    expect(() => {
      admission.check("noisy");
    }).toThrow(OverloadedError);
    expect(() => {
      admission.check("small");
    }).not.toThrow();
    expect(() => {
      admission.check("new");
    }).not.toThrow();
  });

  it("once full, sheds every tenant at or above an equal share of the limit", () => {
    const admission = control();
    // Four tenants with work: an equal share is 25.
    admission.record(
      120,
      new Map([
        ["a", 40],
        ["b", 25],
        ["c", 24],
        ["d", 31],
      ]),
    );

    const admitted = ["a", "b", "c", "d"].filter((tenant) => {
      try {
        admission.check(tenant);
        return true;
      } catch {
        return false;
      }
    });

    expect(admitted).toEqual(["c"]);
  });

  it("sheds everyone when the queue is full and who holds it is unknown", () => {
    const admission = control();
    admission.record(100);

    expect(() => {
      admission.check("anyone");
    }).toThrow(OverloadedError);
  });

  it("says when it needs per-tenant counts: only once the queue is full", () => {
    const admission = control();

    expect(admission.isFull(99)).toBe(false);
    expect(admission.isFull(100)).toBe(true);
  });
});
