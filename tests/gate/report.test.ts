// Offline unit tests for gate-report assembly, the evidence digest and the emitter
// inventory (spec section 16; plan task T12). No work root, no harness, no model.

import { describe, expect, test } from "bun:test";
import {
  EMITTERS,
  WORK_ROOT_PLACEHOLDER,
  assembleGateReport,
  checksFromResults,
  computeEvidenceDigest,
  stableStringify,
  validateGateReport,
  type GateCheck,
  type IndependentVerification,
} from "./lib/report.ts";
import { GATE_IDS, gateResult, pass, unsupported, type GateResult } from "../acceptance/lib/types.ts";

/** A synthetic all-pass set of five gate results. */
function allPass(): GateResult[] {
  return GATE_IDS.map((id) => gateResult(id, `gate ${id}`, [pass("leg", "established")]));
}

const PINS = { toolchain: { bun: { ci: "1.4.1" } }, harnesses: { claude: { version: "2.1.314" } } };

const REVIEW: IndependentVerification = {
  reviewerModelFamily: "gpt-6.2-astra",
  observedReviewerIdentity: "codex-reviewer",
  producerIdentity: "claude-opus",
  verdict: "pass",
  boundRevision: "abc1234",
  boundEvidenceDigest: "sha256:deadbeef",
};

describe("checksFromResults maps the five gates to the schema checks", () => {
  test("exactly one check per id, ordered G-A..G-E, with local-verified evidence", () => {
    const checks = checksFromResults(allPass());
    expect(checks.map((c) => c.id)).toEqual([...GATE_IDS]);
    expect(checks.every((c) => c.evidenceLevel === "local-verified")).toBe(true);
    expect(checks.every((c) => c.outcome === "pass")).toBe(true);
  });

  test("an unsupported check carries a required reason", () => {
    const results = allPass();
    results[2] = gateResult("G-C", "gate G-C", [unsupported("boundary", "not provisioned", "no AFW_ACCEPTANCE_BOUNDARY")]);
    const checks = checksFromResults(results);
    const gc = checks.find((c) => c.id === "G-C") as GateCheck;
    expect(gc.outcome).toBe("unsupported");
    expect(typeof gc.reason).toBe("string");
    expect((gc.reason ?? "").length).toBeGreaterThan(0);
  });

  test("a missing result is a structural error", () => {
    expect(() => checksFromResults(allPass().slice(0, 4))).toThrow();
  });
});

describe("the assembled report satisfies the gate-report schema", () => {
  test("a full all-pass report validates and enumerates the section 17.1 emitters", () => {
    const report = assembleGateReport({
      boundaryPolicyVerified: true,
      revision: "abc1234",
      host: "Windows_NT 10.0 x64",
      pins: PINS,
      checks: checksFromResults(allPass()),
      independentVerification: REVIEW,
    });
    const v = validateGateReport(report);
    expect(v.ok).toBe(true);

    // Delivered must enumerate portable + opencode; deferred the full native-only set.
    expect(report.emitters.delivered).toEqual([...EMITTERS.delivered]);
    expect(report.emitters.deferred).toEqual([...EMITTERS.deferred]);
    for (const e of ["portable", "opencode"]) expect(report.emitters.delivered).toContain(e);
    for (const e of ["hermes", "antigravity", "pi", "gemini", "kimi", "codex", "skills"]) {
      expect(report.emitters.deferred).toContain(e);
    }
    expect(report.workRoot).toBe(WORK_ROOT_PLACEHOLDER);
    expect(report.checks).toHaveLength(5);
  });

  test("workRoot is never a real machine path (placeholder only)", () => {
    const report = assembleGateReport({
      boundaryPolicyVerified: true,
      revision: "abc1234",
      host: "h",
      pins: PINS,
      checks: checksFromResults(allPass()),
      independentVerification: REVIEW,
    });
    expect(report.workRoot).not.toMatch(/^[A-Za-z]:[\\/]/);
    expect(report.workRoot).not.toContain("/home/");
  });
});

describe("the evidence digest is deterministic over the ordered evidence + pins + host", () => {
  test("same inputs yield the same digest; the digest binds the review", () => {
    const checks = checksFromResults(allPass());
    const d1 = computeEvidenceDigest({ boundaryPolicyVerified: true, revision: "r", host: "h", pins: PINS, checks });
    const d2 = computeEvidenceDigest({ boundaryPolicyVerified: true, revision: "r", host: "h", pins: PINS, checks });
    expect(d1).toBe(d2);
    expect(d1).toMatch(/^sha256:[0-9a-f]{64}$/);

    // The digest assembled into the report equals a direct computation.
    const report = assembleGateReport({
      boundaryPolicyVerified: true,
      revision: "r",
      host: "h",
      pins: PINS,
      checks,
      independentVerification: REVIEW,
    });
    expect(report.evidenceDigest).toBe(d1);
  });

  test("a changed outcome, revision, host or pins changes the digest", () => {
    const base = checksFromResults(allPass());
    const d0 = computeEvidenceDigest({ boundaryPolicyVerified: true, revision: "r", host: "h", pins: PINS, checks: base });

    const changedOutcome = checksFromResults(
      allPass().map((r, i) => (i === 0 ? gateResult("G-A", "gate G-A", [unsupported("x", "y", "z")]) : r)),
    );
    expect(computeEvidenceDigest({ boundaryPolicyVerified: true, revision: "r", host: "h", pins: PINS, checks: changedOutcome })).not.toBe(d0);
    expect(computeEvidenceDigest({ boundaryPolicyVerified: true, revision: "r2", host: "h", pins: PINS, checks: base })).not.toBe(d0);
    expect(computeEvidenceDigest({ boundaryPolicyVerified: true, revision: "r", host: "h2", pins: PINS, checks: base })).not.toBe(d0);
    expect(computeEvidenceDigest({ boundaryPolicyVerified: true, revision: "r", host: "h", pins: { x: 1 }, checks: base })).not.toBe(d0);
  });

  test("stableStringify sorts object keys recursively (order-independent)", () => {
    expect(stableStringify({ b: 1, a: { d: 2, c: 3 } })).toBe(stableStringify({ a: { c: 3, d: 2 }, b: 1 }));
  });
});
