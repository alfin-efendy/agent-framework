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
import { GateRegistryError, parseOnly, validateRegistry } from "./run.ts";
import { aggregate, boundaryVerdict, gateResult, pass, fail, unsupported, GATE_IDS, type BoundaryStatus, type GateModule } from "./lib/types.ts";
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

describe("boundaryVerdict is not a blind constant: it distinguishes the three outcomes", () => {
  const base = { observed: false, policyVerified: true, reason: "r" } as const;
  test("an UNPROVISIONED host is `unsupported` (an honest non-pass, not a fail)", () => {
    const b: BoundaryStatus = { ...base, enforceable: false, provisioned: false };
    expect(boundaryVerdict(b)).toBe("unsupported");
  });
  test("a PROVISIONED but unobserved/permissive boundary is a `fail` (never unsupported)", () => {
    const b: BoundaryStatus = { ...base, enforceable: false, provisioned: true };
    expect(boundaryVerdict(b)).toBe("failed");
  });
  test("a PROVISIONED and OBSERVED boundary is `enforced` (a real pass path)", () => {
    const b: BoundaryStatus = { ...base, enforceable: true, provisioned: true, observed: true };
    expect(boundaryVerdict(b)).toBe("enforced");
  });
});
