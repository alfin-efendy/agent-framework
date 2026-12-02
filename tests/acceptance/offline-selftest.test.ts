// Offline structural self-tests for the acceptance runner (spec section 16; plan
// task T11).
//
// This is a discoverable `bun:test` file INSIDE `tests/acceptance/`. Its purpose is
// twofold:
//   1. it proves the runner's structural invariants offline (the five gate modules
//      form a valid registry — exactly one per id G-A..G-E — the Phase-1 registry
//      holds exactly GATE-2 and GATE-3 and is reachable only over a composition the
//      trusted wiring minted, and the aggregate / outcome helpers behave), with NO
//      harness and NO model call (the checks that build a genuine composition need
//      only the work root, which every gate and CI run sets); and
//   2. it is the concrete demonstration that the paid acceptance suite stays OUT of
//      a bare `bun test`: `bunfig.toml`'s `pathIgnorePatterns` excludes
//      `tests/acceptance/**`, so a bare `bun test` never discovers this file (or any
//      gate), while the dedicated runner reaches the gates by EXPLICIT import. The
//      five gates themselves are driven only by `tests/acceptance/run.ts`, never by
//      `bun test` discovery.

import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as path from "node:path";
import {
  GateRegistryError, PHASE1_REGISTRY, isPhase1AcceptanceId, parseOnly, phase1GateRunners, report, validatePhase1Registry, validateRegistry,
  type AcceptanceRun,
} from "./run.ts";
import {
  aggregate, confinedWorkerUnsupported, CONFINED_WORKER_UNSUPPORTED, gateResult, pass, fail, unsupported, GATE_IDS, PHASE1_ACCEPTANCE_IDS,
  type GateModule,
} from "./lib/types.ts";
import { UNCOMPOSED_SEAMS, createPhase1Composition, isTrustedComposition, type Phase1Composition } from "./lib/phase1-wiring.ts";
import { resolvedRepoRoot, resolvedWorkRoot } from "./lib/env.ts";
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

// ---- The Phase-1 registry (plan phase-1-wave-6-7 section 8) ----------------------------
//
// `--only GATE-2` / `--only GATE-3` reach their assemblers ONLY through the trusted
// Phase-1 registry of `run.ts`, over a composition minted by `lib/phase1-wiring.ts`.
// These checks need no harness, no provisioning and no model: they prove the registry's
// shape, that a forged composition is refused by every entry point, and (where the work
// root is set, as in every gate and CI run) that a genuine composition is accepted, keeps
// GATE-3 out of the project repository and fails closed on the seams no unit exposes yet.

describe("the Phase-1 registry is structurally sound", () => {
  test("it holds exactly one module per Phase-1 id, each carrying its own id", () => {
    expect(() => validatePhase1Registry(PHASE1_REGISTRY as unknown as Record<string, { readonly id: string }>)).not.toThrow();
    expect(Object.keys(PHASE1_REGISTRY).sort()).toEqual([...PHASE1_ACCEPTANCE_IDS]);
    for (const id of PHASE1_ACCEPTANCE_IDS) expect(PHASE1_REGISTRY[id].id).toBe(id);
    expect(Object.isFrozen(PHASE1_REGISTRY)).toBe(true);
  });

  test("a missing, extra, mis-identified or doubly registered Phase-1 module fails closed", () => {
    const g2 = PHASE1_REGISTRY["GATE-2"];
    const g3 = PHASE1_REGISTRY["GATE-3"];
    expect(() => validatePhase1Registry({ "GATE-2": g2 })).toThrow(GateRegistryError);
    expect(() => validatePhase1Registry({ "GATE-2": g2, "GATE-3": g3, "GATE-1": { id: "GATE-1" } })).toThrow(GateRegistryError);
    expect(() => validatePhase1Registry({ "GATE-2": g2, "GATE-3": { id: "GATE-2" } })).toThrow(GateRegistryError);
    expect(() => validatePhase1Registry({ "GATE-2": g2, "GATE-3": g2 })).toThrow(GateRegistryError);
  });

  test("--only parses the Phase-1 ids; GATE-1 and unknown ids are usage errors", () => {
    expect(parseOnly(["--only", "GATE-2"])).toBe("GATE-2");
    expect(parseOnly(["--only=gate-3"])).toBe("GATE-3");
    expect(isPhase1AcceptanceId(parseOnly(["--only", "GATE-2"]))).toBe(true);
    expect(isPhase1AcceptanceId(parseOnly(["--only", "G-A"]))).toBe(false);
    expect(() => parseOnly(["--only", "GATE-1"])).toThrow(GateRegistryError);
    expect(() => parseOnly(["--only", "GATE-4"])).toThrow(GateRegistryError);
  });

  test("each gate module exposes nothing but the module the registry holds", async () => {
    const g2 = await import("./gates/gate-2-probes.ts");
    const g3 = await import("./gates/gate-3-cross-harness.ts");
    expect(Object.keys(g2)).toEqual(["default"]);
    expect(Object.keys(g3)).toEqual(["default"]);
    expect(g2.default).toBe(PHASE1_REGISTRY["GATE-2"]);
    expect(g3.default).toBe(PHASE1_REGISTRY["GATE-3"]);
    expect(Object.isFrozen(g2.default) && Object.isFrozen(g3.default)).toBe(true);
  });
});

describe("a Phase-1 assembler is reachable only through a composition the trusted wiring minted", () => {
  // A structurally complete look-alike: every field a caller could hand in, none of it minted.
  const forged = {
    revision: "0".repeat(40), repoRoot: ".", workRoot: ".", trusted: {}, context: {}, gate2Options: {}, gate3Seams: {},
    inventoryConformance: async () => ({}), inventoryInputs: async () => ({}), bindGate2Summary: () => undefined,
  } as unknown as Phase1Composition;

  test("the wiring does not recognise a look-alike composition", () => {
    expect(isTrustedComposition(forged)).toBe(false);
    expect(isTrustedComposition({ ...forged })).toBe(false);
    expect(isTrustedComposition(undefined)).toBe(false);
  });

  test("every module entry point refuses it", async () => {
    expect(() => PHASE1_REGISTRY["GATE-2"].providers(forged)).toThrow(/trusted Phase-1 wiring/);
    expect(() => PHASE1_REGISTRY["GATE-3"].providers(forged)).toThrow(/trusted Phase-1 wiring/);
    await expect(PHASE1_REGISTRY["GATE-2"].run(forged)).rejects.toThrow(/trusted Phase-1 wiring/);
    await expect(PHASE1_REGISTRY["GATE-2"].summary(forged)).rejects.toThrow(/trusted Phase-1 wiring/);
    await expect(PHASE1_REGISTRY["GATE-3"].run(forged, {} as never)).rejects.toThrow(/trusted Phase-1 wiring/);
  });

  test("the gate runners built over it refuse to run either gate", async () => {
    const runners = phase1GateRunners(forged);
    await expect(runners.runGate2()).rejects.toThrow(/trusted Phase-1 wiring/);
    await expect(runners.runGate3({} as never)).rejects.toThrow(/trusted Phase-1 wiring/);
  });

  test("the composition binds a full commit id only", () => {
    expect(() => createPhase1Composition({ repoRoot: ".", workRoot: ".", revision: "HEAD" })).toThrow(/full commit id/);
  });
});

describe("a genuine composition (work root set)", () => {
  const hasWorkRoot = Boolean(process.env.AFW_WORK_ROOT);
  const compose = (): Phase1Composition => {
    const repoRoot = resolvedRepoRoot();
    const revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
    return createPhase1Composition({ repoRoot, workRoot: resolvedWorkRoot(), revision });
  };

  test.if(hasWorkRoot)("is trusted, and the registry assembles every provider of both gates over it", () => {
    const composition = compose();
    expect(isTrustedComposition(composition)).toBe(true);
    const g2 = PHASE1_REGISTRY["GATE-2"].providers(composition);
    const g3 = PHASE1_REGISTRY["GATE-3"].providers(composition);
    // GATE-2: eight launch paths, runner-provisioning, the probe legs, the registry and the inventory.
    expect(g2.map((p) => p.name).filter((name) => name.endsWith("-launch-path"))).toHaveLength(8);
    expect(g2.map((p) => p.name)).toEqual(expect.arrayContaining(["runner-provisioning", "probe:", "registry", "inventory"]));
    expect(g2.every((p) => p.gate === "GATE-2")).toBe(true);
    // GATE-3: W6-X's legs, both rehearsals and the three detached-client legs.
    expect(g3.map((p) => p.name)).toEqual(expect.arrayContaining([
      "narrowed-grant-receiver", "narrowed-grant-os-denial", "git-admin-denied", "cross-run-denials", "writers-two-harnesses",
      "negative-writers", "interrupt-race-resumers", "exact-two-commit-merge", "cross-model-live", "same-family-rejected-live",
      "commit-service-rehearsal", "cross-model-rehearsal", "detached-client-cli", "detached-client-mcp", "detached-client-library",
    ]));
    expect(g3.every((p) => p.gate === "GATE-3")).toBe(true);
    // The context carries the trusted runner tuple's policy, and ONE launcher serves everything.
    expect(composition.context.policy).toBe(composition.trusted.runnerTuple(composition.revision).policy);
    expect(composition.context.launcherFactory()).toBe(composition.boundary.launcher);
  });

  test.if(hasWorkRoot)("binds its provisioning snapshot to its own revision only", () => {
    const composition = compose();
    expect(() => composition.trusted.provisioningSnapshot("f".repeat(40))).toThrow(/bound to/);
  });

  test.if(hasWorkRoot)("never composes a GATE-3 daemon outside a scratch scene repository", async () => {
    const composition = compose();
    await expect(composition.context.daemonFactory({ gate: "GATE-3", scope: "no-scene" })).rejects.toThrow(/scratch scene repository/);
    await expect(composition.context.daemonFactory({
      gate: "GATE-3", scope: "project", options: { repoDir: composition.repoRoot, workRoot: path.join(composition.workRoot, "tmp") },
    })).rejects.toThrow(/GATE-3 evidence directory/);
  });

  test.if(hasWorkRoot)("fails closed, with the exact missing piece, on the seams no unit exposes yet", async () => {
    const composition = compose();
    const confinement = composition.gate3Seams.confinement!;
    await expect(confinement(composition.context, "git-admin-denied", undefined)).rejects.toThrow(UNCOMPOSED_SEAMS.gitAdmin);
    await expect(confinement(composition.context, "cross-run-denials", undefined)).rejects.toThrow(UNCOMPOSED_SEAMS.crossRunControl);
    await expect(confinement(composition.context, "narrowed-grant-os-denial", undefined)).rejects.toThrow(UNCOMPOSED_SEAMS.osDenial);
    await expect(composition.gate2Options.crossRunControls!({ workers: [{}, {}] } as never)).rejects.toThrow(UNCOMPOSED_SEAMS.crossRunControl);
  });
});

describe("the operator's trusted model table (shared by the daemon entry and the gate wiring)", () => {
  const hasWorkRoot = Boolean(process.env.AFW_WORK_ROOT);
  test.if(hasWorkRoot)("absent is empty; a known family is read; a malformed table or an unknown family fails closed", async () => {
    const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import("node:fs");
    const { readOperatorModelTable, operatorModelTablePath, MODEL_TABLE_FORMAT } = await import("../../packages/cli/src/cli.ts");
    const base = path.join(resolvedWorkRoot(), "tmp");
    mkdirSync(base, { recursive: true });
    const root = mkdtempSync(path.join(base, "afw-model-table-"));
    try {
      expect(readOperatorModelTable(root)).toEqual({});
      mkdirSync(path.dirname(operatorModelTablePath(root)), { recursive: true });
      const write = (value: unknown) => writeFileSync(operatorModelTablePath(root), JSON.stringify(value));
      write({ format: MODEL_TABLE_FORMAT, models: { "model-a": "anthropic", "model-b": "openai" } });
      expect(readOperatorModelTable(root)).toEqual({ "model-a": "anthropic", "model-b": "openai" });
      write({ format: MODEL_TABLE_FORMAT, models: { "model-a": "no-such-family" } });
      expect(() => readOperatorModelTable(root)).toThrow(/unknown family/);
      write({ format: MODEL_TABLE_FORMAT, models: {}, extra: true });
      expect(() => readOperatorModelTable(root)).toThrow(/must be/);
      write({ models: { "model-a": "anthropic" } });
      expect(() => readOperatorModelTable(root)).toThrow(/must be/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
