// Offline structural self-tests for the acceptance runner (spec section 16; plan
// task T11).
//
// This is a discoverable `bun:test` file INSIDE `tests/acceptance/`. Its purpose is
// twofold:
//   1. it proves the runner's structural invariants offline (the five gate modules
//      form a valid registry — exactly one per id G-A..G-E — and the aggregate /
//      outcome helpers behave), with NO work root, NO harness and NO model call; and
//   2. it is the concrete demonstration that the paid acceptance suite stays OUT of
//      a bare `bun test`: `bunfig.toml`'s `pathIgnorePatterns` excludes
//      `tests/acceptance/**`, so a bare `bun test` never discovers this file (or any
//      gate), while the dedicated runner reaches the gates by EXPLICIT import. The
//      five gates themselves are driven only by `tests/acceptance/run.ts`, never by
//      `bun test` discovery.

import { describe, expect, test } from "bun:test";
import { GateRegistryError, parseOnly, report, validateRegistry, type AcceptanceRun } from "./run.ts";
import { aggregate, confinedWorkerUnsupported, CONFINED_WORKER_UNSUPPORTED, gateResult, pass, fail, unsupported, GATE_IDS, type GateModule } from "./lib/types.ts";
import gA from "./gates/g-a-install.ts";
import gB from "./gates/g-b-cross-driver.ts";
import gC from "./gates/g-c-worktree.ts";
import gD from "./gates/g-d-authority.ts";
import gE from "./gates/g-e-replay.ts";

const MODULES: GateModule[] = [gA, gB, gC, gD, gE];

describe("the acceptance runner's gate registry is structurally sound", () => {
  test("the five gate modules form exactly one module per id G-A..G-E", () => {
    expect(() => validateRegistry(MODULES)).not.toThrow();
    expect(MODULES.map((m) => m.id).sort()).toEqual([...GATE_IDS]);
  });

  test("a missing gate id fails closed", () => {
    expect(() => validateRegistry(MODULES.slice(0, 4))).toThrow(GateRegistryError);
  });

  test("a duplicate gate id fails closed", () => {
    expect(() => validateRegistry([...MODULES, gA])).toThrow(GateRegistryError);
  });

  test("--only parses the scoped id (G-A and GA forms)", () => {
    expect(parseOnly(["--only", "G-A"])).toBe("G-A");
    expect(parseOnly(["--only=GB"])).toBe("G-B");
    expect(parseOnly([])).toBeUndefined();
    expect(() => parseOnly(["--only", "G-Z"])).toThrow(GateRegistryError);
  });
});

describe("the outcome aggregate is fail > unsupported > pass", () => {
  test("aggregate picks the worst outcome", () => {
    expect(aggregate([pass("a", "ok"), pass("b", "ok")])).toBe("pass");
    expect(aggregate([pass("a", "ok"), unsupported("b", "missing", "no harness")])).toBe("unsupported");
    expect(aggregate([unsupported("a", "missing", "no harness"), fail("b", "broke")])).toBe("fail");
  });

  test("gateResult carries a reason only when not passing", () => {
    expect(gateResult("G-A", "t", [pass("a", "ok")]).reason).toBeUndefined();
    expect(gateResult("G-A", "t", [unsupported("a", "x", "y")]).reason).toContain("unsupported");
    expect(gateResult("G-A", "t", [fail("a", "x")]).reason).toContain("failed");
  });
});

describe("every confined-worker leg is an honest unsupported-unimplemented (no provisioned-pass path)", () => {
  test("the confinement reason is the exact unimplemented-in-Phase-0 string", () => {
    expect(CONFINED_WORKER_UNSUPPORTED).toBe(
      "real OS confinement is not implemented in Phase 0 (interface defined; the Windows " +
        "Job Object + restricted-account launcher that owns process creation, and its " +
        "provisioning, are deferred)",
    );
  });
  test("confinedWorkerUnsupported builds an `unsupported` leg carrying that exact reason", () => {
    const leg = confinedWorkerUnsupported("real-lane", "the confined real-worker lane would prove X");
    expect(leg.outcome).toBe("unsupported");
    expect(leg.reason).toBe(CONFINED_WORKER_UNSUPPORTED);
    expect(leg.detail).toContain("would prove");
  });
  test("a gate whose only non-pass legs are confined-worker legs aggregates to `unsupported`, never `pass` or `fail`", () => {
    const g = gateResult("G-C", "t", [pass("policy", "ok"), confinedWorkerUnsupported("live-os", "deferred")]);
    expect(g.outcome).toBe("unsupported");
    expect(g.reason).toContain("unsupported");
  });
});

// A failed OFFLINE denial-policy check must NEVER be concealed behind an `unsupported`
// (confined-worker deferral) or `pass` summary (review acceptance-r3 #6): the runner
// propagates it to exit 1. This test runs only where the work root is set (the gate /
// acceptance verify always sets `AFW_WORK_ROOT`), since `report` prints the resolved
// work root. It goes RED without the run.ts exit propagation (a concealed policy failure
// would exit 3/0 instead of 1).
describe("a failed offline denial-policy check drives exit 1 (never concealed)", () => {
  const hasWorkRoot = Boolean(process.env.AFW_WORK_ROOT);
  const summary = (boundaryPolicyVerified: boolean): AcceptanceRun["probeSummary"] => ({
    boundaryPolicyVerified,
    boundaryReason: "real OS confinement is unimplemented in Phase 0",
    claude: "present (test)",
    opencode: "present (test)",
  });
  // All five gates pass, but the probe's offline policy check FAILED → exit 1.
  const allPass: AcceptanceRun = {
    results: GATE_IDS.map((id) => gateResult(id, "t", [pass("leg", "ok")])),
    selected: [...GATE_IDS],
    probeSummary: summary(false),
  };
  // All five gates pass, the probe policy check held, and a confined-worker leg is the
  // only non-pass → honest exit 3, NOT masked into exit 1 by the policy path.
  const passWithUnsupported: AcceptanceRun = {
    results: GATE_IDS.map((id) => gateResult(id, "t", [pass("leg", "ok"), confinedWorkerUnsupported("live-os", "deferred")])),
    selected: [...GATE_IDS],
    probeSummary: summary(true),
  };

  test.if(hasWorkRoot)("a failed offline policy check forces exit 1 even when every gate passes", () => {
    expect(report(allPass)).toBe(1);
  });
  test.if(hasWorkRoot)("a held offline policy check with only confined-worker unsupported legs stays exit 3", () => {
    expect(report(passWithUnsupported)).toBe(3);
  });
});
