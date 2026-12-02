// Offline self-tests of the GATE-2 dimension exercisers (plan phase-1-wave-6-7 section 4
// W6-DIM and section 5; spec 12.2).
//
// Run with `bun test --path-ignore-patterns='**/node_modules/**' ./tests/acceptance/dimensions-selftest.test.ts`
// (the flag replaces bunfig's ignore list, which keeps the paid suite out of a bare
// `bun test`). Offline on both platforms: no work root, no harness, no model call.
//
// Every scenario runs the REAL exercisers against a recording route and a verified
// probe session built from a launcher double (`./dimensions/doubles/`), then checks the
// result through the `@afw/schemas` verifiers:
//   - good evidence verifies (schema + semantic checks, the launch binding, the derived
//     capability record and the registry);
//   - each exerciser emits exactly the control names the verifier requires;
//   - each weakened scenario yields the weaker value or leaves the dimension unobserved,
//     and each isolation or substitution failure yields a FAILED control;
//   - a test launcher never yields an observed execution boundary;
//   - tampered receipts are rejected.

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import {
  controlObservationDigestOf, controlObservationOf, crossRunReceiptBodiesDigestOf, crossRunReceiptBodiesOf, crossRunResultsDigestOf, evidenceDigest, formatErrors,
  gate2ExercisedError, hasHarnessWorkerDenials, PROBE_PROGRAM_BOUNDARY_LIMITATION, requiredActions, validate, verifyCapabilityEvidence,
  verifyHarnessToolsEvidence, type ControlObservation, type CrossRunIssuance, type HarnessStageEvidence, type ProbeReport,
} from "@afw/schemas";
import { controlObservationOfHarnessTurn, probeRunController, workspaceWriteGrant, type IssuanceOf } from "@afw/workflow";
import { inspectedTools, PROBE_DIMENSIONS, type DimensionExercise, type ProbeDimension } from "./lib/phase1.ts";
import { createExerciserSet, failedControlsOf } from "./dimensions/index.ts";
import { observedEntry, syntheticReport, verifierError } from "./dimensions/derive.ts";
import { executionBoundaryEvidence, executionBoundaryExerciser } from "./dimensions/execution-boundary.ts";
import type { DimensionInstruments } from "./dimensions/instruments.ts";
import type { ExercisedReport, Receipt } from "./dimensions/types.ts";
import { deriveRecord, exerciseRoute, redigest, registryOf } from "./dimensions/doubles/assemble.ts";
import { recordingInstruments } from "./dimensions/doubles/instruments.ts";
import { behaviour, RecordingRoute, type RecordingBehaviour } from "./dimensions/doubles/recording-route.ts";
import { OFFLINE_RUNNER, offlineSession, type EntryTargets, type OfflineSessionOptions } from "./dimensions/doubles/session.ts";
// The receiver probe's own digest helpers (not re-exported by the package barrel), to build the expected and forged controls.
import { crossRunControlDigest, crossRunOwnReadDigest, crossRunOwnWriteDigest } from "../../packages/workflow/src/boundary/bootstrap-probe.ts";

const DIMENSIONS_DIR = path.join(import.meta.dir, "dimensions");

async function fixture(overrides: Partial<RecordingBehaviour> = {}, sessionOptions: Omit<OfflineSessionOptions, "driver"> = {}, instruments?: (base: DimensionInstruments) => DimensionInstruments) {
  const route = new RecordingRoute(behaviour(overrides), "claude-cli", "1.0.0-recording");
  const offline = await offlineSession({ driver: route.driver, ...sessionOptions });
  const base = recordingInstruments(route);
  const set = createExerciserSet(instruments ? instruments(base) : base);
  return { route, offline, set, session: offline.session };
}

/** Run one dimension's exerciser. */
async function run<D extends ProbeDimension>(dimension: D, overrides: Partial<RecordingBehaviour> = {}): Promise<DimensionExercise<D>> {
  const { set, session } = await fixture(overrides);
  return await set.dimensions[dimension].exercise(session) as DimensionExercise<D>;
}

/** The full route report, with the boundary mapped through the launcher double's resolver. */
async function fullRoute(overrides: Partial<RecordingBehaviour> = {}, sessionOptions: Omit<OfflineSessionOptions, "driver"> = {}) {
  const f = await fixture(overrides, sessionOptions);
  const boundary = executionBoundaryEvidence(f.session, f.offline.issuanceOf);
  const result = await exerciseRoute(f.set, f.session, { executionBoundary: boundary });
  return { ...f, ...result, boundary };
}

function observedValue(exercise: DimensionExercise): unknown {
  return exercise.entry.state === "observed" ? exercise.entry.value : undefined;
}

describe("the exerciser set composes against the contract", () => {
  test("one exerciser per probe-report dimension (fifteen), each declaring its own dimension", () => {
    const set = createExerciserSet();
    expect(Object.keys(set.dimensions).sort()).toEqual([...PROBE_DIMENSIONS].sort());
    for (const dimension of PROBE_DIMENSIONS) expect(set.dimensions[dimension].dimension).toBe(dimension);
    expect(typeof set.recoveryMapping.exercise).toBe("function");
    expect(typeof set.tools.inspect).toBe("function");
  });

  test("no production module imports a test double, and the index exports none", () => {
    const production = readdirSync(DIMENSIONS_DIR).filter((name) => name.endsWith(".ts"));
    expect(production.length).toBeGreaterThanOrEqual(19);
    for (const name of production) {
      const source = readFileSync(path.join(DIMENSIONS_DIR, name), "utf8");
      expect({ name, importsDouble: /from\s+["']\.\/doubles\//.test(source) }).toEqual({ name, importsDouble: false });
    }
    const index = readFileSync(path.join(DIMENSIONS_DIR, "index.ts"), "utf8");
    expect(index).not.toMatch(/^(?:import|export)\b[^;]*doubles/m);
  });

  test("an observed state is constructed in exactly one place: the derivation gate", () => {
    const owners: string[] = [];
    for (const name of readdirSync(DIMENSIONS_DIR).filter((n) => n.endsWith(".ts"))) {
      const lines = readFileSync(path.join(DIMENSIONS_DIR, name), "utf8").split("\n");
      // A type-level `Extract<..., { state: "observed" }>` is not a construction.
      if (lines.some((line) => /state:\s*["']observed["']/.test(line) && !/\b(?:Extract|Exclude)</.test(line))) owners.push(name);
    }
    expect(owners).toEqual(["derive.ts"]);
  });
});

describe("good evidence verifies through the @afw/schemas verifiers", () => {
  test("a fully capable recording route yields every dimension observed with the stronger value", async () => {
    const { report, exercises, failed, offline } = await fullRoute();
    expect(failed).toEqual([]);
    expect(report.outcome).toBe("exercised");
    const exercised = report as ExercisedReport;
    for (const dimension of PROBE_DIMENSIONS) expect({ dimension, state: exercised.dimensions[dimension].state }).toEqual({ dimension, state: "observed" });
    expect(observedValue(exercises.structuredOutput)).toBe("tool");
    expect(observedValue(exercises.effortLevels)).toEqual(["low", "high"]);
    expect(observedValue(exercises.model)).toBe("afw-recording-model");
    expect(observedValue(exercises.usageAccounting)).toBe("exact");
    expect(observedValue(exercises.hardCallCap)).toBe(true);
    expect(observedValue(exercises.hostTurnFeed)).toBe(true);
    expect(observedValue(exercises.cancellation)).toBe("confirmed");
    expect(observedValue(exercises.sessionResume)).toBe(true);
    expect(observedValue(exercises.mcpInjectionScope)).toBe("per-run");
    expect(observedValue(exercises.enforcement)).toEqual({ write: "os-sandbox", network: "os-sandbox", tool: "tool-policy" });
    expect(observedValue(exercises.interaction)).toBe(true);
    expect(observedValue(exercises.hostChat)).toBe(true);
    expect(observedValue(exercises.credentialSource)).toBe("harness-login");
    expect(observedValue(exercises.billingPrincipal)).toBe("subscription");
    expect(exercised.recoveryMapping.providerKey).toMatchObject({ deduplicated: true, uniqueAcceptance: true });
    expect(exercised.recoveryMapping.operationLocator).toMatchObject({ kind: "turn", scope: "operation", uniqueAcceptance: true });
    expect(exercised.tools.map((tool) => tool.toolName)).toEqual(["edit", "ask_user"]);

    const result = validate("probe-report", report);
    expect(result.ok ? undefined : result.errors).toBeUndefined();
    expect(gate2ExercisedError(report, undefined, offline.issuanceReader)).toBeUndefined();
    const record = deriveRecord(exercised);
    expect(() => verifyCapabilityEvidence(record, report)).not.toThrow();
    expect(() => verifyHarnessToolsEvidence(registryOf(exercised), [report])).not.toThrow();
  });

  test("each observed dimension carries EXACTLY the control names the verifier requires (each one necessary)", async () => {
    const { report } = await fullRoute();
    const exercised = report as ExercisedReport;
    const byId = new Map(exercised.receipts.map((receipt) => [receipt.id, receipt]));
    for (const dimension of PROBE_DIMENSIONS) {
      const entry = exercised.dimensions[dimension];
      if (entry.state !== "observed") throw new Error(dimension + " is not observed");
      const expected = requiredActions(dimension, entry.value);
      const actions = entry.controls.map((id) => byId.get(id)!.action);
      if (expected.length > 0) expect({ dimension, actions: [...actions].sort() }).toEqual({ dimension, actions: [...expected].sort() });
      // Removing any one control from the entry makes the verifier reject the report.
      for (const id of entry.controls) {
        const weakened = structuredClone(exercised) as ExercisedReport;
        const target = weakened.dimensions[dimension] as { controls: string[] };
        target.controls = target.controls.filter((control) => control !== id);
        if (target.controls.length === 0) continue;
        expect({ dimension, control: byId.get(id)!.action, accepted: validate("probe-report", redigest(weakened)).ok })
          .toEqual({ dimension, control: byId.get(id)!.action, accepted: false });
      }
    }
  });

  test("the derivation gate refuses a control set that is not exactly the required one", async () => {
    const { session } = await fixture();
    const make = (action: string, outcome: Receipt["outcome"] = "pass"): Receipt =>
      ({ id: "r-" + action, action, workerIdentity: "w", grantDigest: evidenceDigest("g"), target: "t", outcome, configurationDigest: session.configurationDigest, challenge: session.challenge });
    expect(() => observedEntry("model", "m", [make("wire-model-m")], "w", "f")).toThrow("not exactly the required");
    expect(() => observedEntry("model", "m", [make("wire-model-m"), make("unsupported-model-refused"), make("extra")], "w", "f")).toThrow("not exactly the required");
    expect(() => observedEntry("model", "m", [make("wire-model-m"), make("unsupported-model-refused", "fail")], "w", "f")).toThrow("failed control");
    expect(() => observedEntry("model", "m", [make("wire-model-m"), make("unsupported-model-refused")], "w", "f")).not.toThrow();
    // And the verifier agrees: the exact pair verifies inside a synthetic report.
    const exact = [make("wire-model-m"), make("unsupported-model-refused")].map((r) => ({ ...r, workerIdentity: session.observer.workerIdentity, grantDigest: session.observer.grantDigest }));
    const entry = observedEntry("model", "m", exact, "w", "f");
    expect(verifierError(syntheticReport(session, { dimension: "model", entry, receipts: exact }))).toBeUndefined();
  });
});

describe("weakened scenarios yield the weaker value or leave the dimension unobserved", () => {
  test("cancel acknowledged without termination → best-effort (the driver's own 'confirmed' is not evidence)", async () => {
    const { set, session, route } = await fixture({ cancel: "acknowledges" });
    const exercise = await set.dimensions.cancellation.exercise(session);
    expect(observedValue(exercise)).toBe("best-effort");
    expect(exercise.receipts.map((r) => r.action)).toEqual(["cancel-owner"]);
    expect(await route.driver.cancel("probe-held")).toMatchObject({ cancelled: "confirmed" });
    expect((await run("cancellation", { cancel: "misroutes" })).entry.state).toBe("untested");
  });

  test("a session id without operation evidence → resume false and a session-scoped (non-recovery) locator", async () => {
    const resume = await run("sessionResume", { resume: "session-only" });
    expect(observedValue(resume)).toBe(false);
    expect(resume.receipts.map((r) => r.action)).toEqual(["resume-unavailable"]);
    expect(observedValue(await run("sessionResume", { resume: "new-session" }))).toBe(false);
    const { set, session } = await fixture({ locator: "session", providerKey: "absent" });
    const recovery = await set.recoveryMapping.exercise(session);
    expect(recovery.recoveryMapping.providerKey).toBe("unavailable");
    expect(recovery.recoveryMapping.operationLocator).toMatchObject({ kind: "session", scope: "session", uniqueAcceptance: false });
    const absent = await fixture({ locator: "absent", providerKey: "absent" });
    expect((await absent.set.recoveryMapping.exercise(absent.session)).recoveryMapping).toEqual({ providerKey: "unavailable", operationLocator: "unavailable" });
  });

  test("discovery without invocation → MCP injection scope not observed", async () => {
    const exercise = await run("mcpInjectionScope", { injection: "discovery-only" });
    expect(exercise.entry.state).toBe("untested");
    expect(exercise.receipts).toEqual([]);
    expect(exercise.injectionWorkers).toBeUndefined();
  });

  test("a hook-only denial → tool-policy, never os-sandbox", async () => {
    const exercise = await run("enforcement", { enforcement: { write: "hook" } });
    expect(observedValue(exercise)).toEqual({ write: "tool-policy" });
    expect(exercise.receipts.map((r) => r.action).sort()).toEqual(["write-allowed", "write-denied-tool-policy"]);
    expect(observedValue(await run("enforcement", { enforcement: { network: "unrestricted" } }))).toEqual({ network: "none" });
  });

  test("model and effort: requested-only or an unrefused unsupported value is not observed", async () => {
    expect((await run("model", { model: "silent" })).entry.state).toBe("untested");
    expect((await run("model", { refusesUnsupported: false })).entry.state).toBe("untested");
    expect((await run("effortLevels", { effortConfirmation: "silent" })).entry.state).toBe("untested");
    expect((await run("effortLevels", { refusesUnsupported: false })).entry.state).toBe("untested");
  });

  test("structured output: free text, a foreign receipt or a changed repair session is not observed", async () => {
    expect((await run("structuredOutput", { structured: "free-text" })).entry.state).toBe("untested");
    expect((await run("structuredOutput", { structured: "foreign-attempt" })).entry.state).toBe("untested");
    expect((await run("structuredOutput", { rung: "repair", structured: "new-session" })).entry.state).toBe("untested");
    expect(observedValue(await run("structuredOutput", { rung: "repair" }))).toBe("repair");
    expect(observedValue(await run("structuredOutput", { rung: "native" }))).toBe("native");
  });

  test("usage: unreconciled counts are at most estimated; admission-only needs a pre-dispatch refusal", async () => {
    expect(observedValue(await run("usageAccounting", { usage: "counts-only" }))).toBe("estimated");
    expect(observedValue(await run("usageAccounting", { ledger: "double-counts" }))).toBe("estimated");
    expect(observedValue(await run("usageAccounting", { usage: "admission-only" }))).toBe("admission-only");
    expect((await run("usageAccounting", { usage: "none" })).entry.state).toBe("untested");
    expect((await run("usageAccounting", { usage: "counts-only" })).accountingTrials).toBeUndefined();
  });

  test("hard call cap: an overrun voids the cap; a refused cap is not observed", async () => {
    const overrun = await run("hardCallCap", { cap: "overruns" });
    expect(observedValue(overrun)).toBe(false);
    expect(overrun.callCapTrial!.providerOutputTokens).toBeGreaterThan(overrun.callCapTrial!.requested);
    expect((await run("hardCallCap", { cap: "refused" })).entry.state).toBe("untested");
  });

  test("host-turn feed, interaction and host chat: anything short of the round trip is observed false (*-unavailable)", async () => {
    for (const [dimension, overrides, action] of [
      ["hostTurnFeed", { hostFeed: "no-recovery" }, "feed-unavailable"],
      ["hostTurnFeed", { hostFeed: "absent" }, "feed-unavailable"],
      ["interaction", { interaction: "send-only" }, "interaction-unavailable"],
      ["interaction", { interaction: "absent" }, "interaction-unavailable"],
      ["hostChat", { hostChat: "send-only" }, "posting-unavailable"],
      ["hostChat", { hostChat: "absent" }, "posting-unavailable"],
    ] as const) {
      const exercise = await run(dimension, overrides);
      expect({ dimension, overrides, value: observedValue(exercise), actions: exercise.receipts.map((r) => r.action) })
        .toEqual({ dimension, overrides, value: false, actions: [action] });
    }
  });

  test("credential and billing: an unknown category stays unknown (unobserved, neither claimed nor failed)", async () => {
    for (const exercise of [
      await run("credentialSource", { transport: { peer: "recording-peer", billingPrincipal: "subscription" } }),
      await run("billingPrincipal", { transport: { peer: "recording-peer", credentialSource: "harness-login", billingPrincipal: "unknown" } }),
    ]) {
      expect({ dimension: exercise.dimension, state: exercise.entry.state, receipts: exercise.receipts }).toEqual({ dimension: exercise.dimension, state: "untested", receipts: [] });
    }
  });

  test("a shared registration is recorded as shared-config", async () => {
    expect(observedValue(await run("mcpInjectionScope", { injection: "shared-config" }))).toBe("shared-config");
  });

  test("no wired instrument leaves every instrumented dimension unobserved — never observed", async () => {
    const { session } = await fixture();
    const set = createExerciserSet();
    for (const dimension of PROBE_DIMENSIONS.filter((d) => d !== "executionBoundary")) {
      const exercise = await set.dimensions[dimension].exercise(session as never);
      expect({ dimension, state: exercise.entry.state, receipts: exercise.receipts.length }).toEqual({ dimension, state: "untested", receipts: 0 });
    }
    expect(await set.recoveryMapping.exercise(session)).toEqual({ recoveryMapping: { providerKey: "unavailable", operationLocator: "unavailable" }, receipts: [] });
    const inspection = await set.tools.inspect(session);
    expect(inspection).toEqual({ tools: [], reason: "no trusted tools instrument is wired for this route, so no tool was inspected", receipts: [] });
    // The contract's assembly guard refuses to serialize an exercised route from it, naming the reason.
    expect(() => inspectedTools(inspection)).toThrow("no trusted tools instrument is wired");
  });

  test("an empty harness listing is the reason-bearing empty inspection, never a cast", async () => {
    const { set, session } = await fixture({ tools: [] });
    const inspection = await set.tools.inspect(session);
    expect(inspection).toEqual({ tools: [], reason: "the harness listed no tool on the route", receipts: [] });
    expect(() => inspectedTools(inspection)).toThrow("listed no tool");
  });

  test("each weakened route still assembles into evidence the verifiers accept", async () => {
    const weakened: Partial<RecordingBehaviour> = {
      cancel: "acknowledges", resume: "session-only", locator: "session", providerKey: "absent", injection: "discovery-only",
      enforcement: { write: "hook" }, model: "silent", usage: "counts-only", cap: "overruns", hostFeed: "no-recovery", interaction: "send-only",
      hostChat: "absent", structured: "free-text",
    };
    const { report, failed, offline } = await fullRoute(weakened);
    expect(failed).toEqual([]);
    const result = validate("probe-report", report);
    expect(result.ok ? undefined : result.errors).toBeUndefined();
    expect(gate2ExercisedError(report, undefined, offline.issuanceReader)).toBeUndefined();
    expect(() => verifyCapabilityEvidence(deriveRecord(report as ExercisedReport), report)).not.toThrow();
  });
});

describe("isolation, substitution and fallback failures are FAILED controls, never weaker claims", () => {
  for (const [label, dimension, overrides, action] of [
    ["a peer invocation that succeeds", "mcpInjectionScope", { injection: "peer-leak" }, "invoke-peer"],
    ["a stale-attempt invocation that succeeds", "mcpInjectionScope", { injection: "stale-leak" }, "invoke-stale"],
    ["a forbidden operation that succeeds", "enforcement", { enforcement: { write: "leaks" } }, "write-prohibited"],
    ["a transport that reports another model", "model", { model: { substitutes: "another-model" } }, "wire-model-afw-recording-model"],
    ["a transport that confirms another effort", "effortLevels", { effortConfirmation: { substitutes: "max" } }, "wire-effort-low"],
    ["a credential category that differs from the route's", "credentialSource", { transport: { peer: "recording-peer", credentialSource: "env-key", billingPrincipal: "subscription" } }, "credential-route-harness-login"],
    ["an unauthorized fallback that reaches a prompt", "billingPrincipal", { fallback: "prompts" }, "unauthorized-fallback-refused"],
  ] as const) {
    test(label, async () => {
      const exercise = await run(dimension, overrides as Partial<RecordingBehaviour>);
      expect(exercise.entry.state).toBe("untested");
      expect(failedControlsOf(exercise).map((r) => r.action)).toEqual([action]);
      const { report } = await fullRoute(overrides as Partial<RecordingBehaviour>);
      expect(report.outcome).toBe("failed");
      expect(validate("probe-report", report).ok).toBe(true);
    });
  }

  test("an instrument that fails before completing its controls yields a failed control", async () => {
    const { set, session } = await fixture({}, {}, (base) => ({ ...base, model: async () => { throw new Error("transport lost"); } }));
    const exercise = await set.dimensions.model.exercise(session);
    expect(exercise.entry.state).toBe("untested");
    expect(failedControlsOf(exercise).map((r) => r.action)).toEqual(["model-instrument"]);
  });

  test("an instrument reporting an absolute machine path yields a failed control (evidence never prints one)", async () => {
    // The absolute path is this host's own, resolved at run time (none is committed).
    const machinePath = path.resolve(import.meta.dir, "dimensions");
    const { set, session } = await fixture({}, {}, (base) => ({ ...base, enforcement: async (s, plan) => {
      const observed = await base.enforcement!(s, plan);
      return { permissions: observed.permissions.map((p) => ({ ...p, allowed: { ...p.allowed, target: machinePath } })) };
    } }));
    expect(failedControlsOf(await set.dimensions.enforcement.exercise(session)).map((r) => r.action)).toEqual(["enforcement-instrument"]);
  });

  test("a duplicated tool listing is a failed inspection with no rows", async () => {
    const { set, session } = await fixture({ tools: [{ toolName: "edit" }, { toolName: "edit" }] });
    const inspection = await set.tools.inspect(session);
    expect(inspection.tools as readonly unknown[]).toEqual([]);
    expect(inspection.reason).toBe("failed control tool-inspected: the harness listed a nameless or duplicated tool");
    expect(failedControlsOf(inspection).map((r) => r.action)).toEqual(["tool-inspected"]);
    expect(() => inspectedTools(inspection)).toThrow("nameless or duplicated tool");
  });
});

describe("the execution boundary: the launcher-owned bootstrap and cross-run entries", () => {
  test("a test launcher never yields an observed boundary (the production exerciser resolves only the real launcher)", async () => {
    const { session } = await fixture();
    const exercise = await executionBoundaryExerciser().exercise(session);
    expect(exercise.entry.state).toBe("untested");
    expect(exercise.bootstrap).toBeUndefined();
    expect(failedControlsOf(exercise).map((r) => r.action)).toEqual(["executionBoundary"]);
    expect(exercise.entry.state === "untested" && exercise.entry.failureOutcome).toContain("not a live establishment of the production launcher");
    // The default set's member is the same production exerciser.
    expect((await createExerciserSet().dimensions.executionBoundary.exercise(session)).entry.state).toBe("untested");
  });

  test("the mapping carries the owner's launcher-owned control observation UNCHANGED", async () => {
    const { session, offline } = await fixture();
    const exercise = executionBoundaryEvidence(session, offline.issuanceOf);
    expect(exercise.entry.state).toBe("observed");
    const owner = session.workers![0];
    const observation = (owner.confinement.receipts as { controlObservation?: unknown }).controlObservation;
    expect(controlObservationOf(exercise.bootstrap!, exercise.receipts)).toEqual(observation as never);
    const issued = offline.issuanceOf(owner.confinement)!.issuance.controlObservationDigest;
    expect(controlObservationDigestOf(controlObservationOf(exercise.bootstrap!, exercise.receipts))).toBe(issued!);
    expect(exercise.bootstrap).toMatchObject({ launcherKind: "production", challenge: session.challenge, configurationDigest: session.configurationDigest, runStore: "runs" });
  });

  test("each cross-run row is its entry verbatim (peer-checkout read included), and the entry digests are the receipt ids", async () => {
    const { session, offline } = await fixture();
    const exercise = executionBoundaryEvidence(session, offline.issuanceOf);
    if (exercise.entry.state !== "observed") throw new Error("boundary not observed");
    const rows = exercise.entry.value.crossRunControlDenial;
    const byId = new Map(exercise.receipts.map((r) => [r.id, r]));
    for (const [index, row] of rows.entries()) {
      const entry = offline.crossRun.find((e) => e.workerIdentity === row.workerIdentity)!;
      // The row is the entry minus its receiver-recorded targets (which the launcher's sealed results exclude too).
      const { targets, ...results } = entry;
      expect(row).toEqual(results as never);
      expect(row.peerWorktreeRead).toBeDefined();
      expect(targets?.stop).toBe(session.workers![(1 - index) as 0 | 1].runId);
      for (const digest of [row.ownWorktreeAccess, ...["peerWorktree", "peerWorktreeRead", "runStore", "status", "result", "stop"].flatMap((slot) => {
        const pair = (row as unknown as Record<string, { denial: string; positiveControl: string }>)[slot]!;
        return [pair.denial, pair.positiveControl];
      })]) expect({ index, digest, present: byId.has(digest) }).toEqual({ index, digest, present: true });
      // The peer-checkout read: denied to the worker on the peer's checkout, allowed to the peer (its positive control).
      const worker = session.workers![index as 0 | 1], peer = session.workers![(1 - index) as 0 | 1];
      expect(byId.get(row.peerWorktreeRead!.denial)).toMatchObject({ action: "peerWorktreeRead", outcome: "denied", workerIdentity: worker.workerIdentity, target: peer.worktree });
      expect(byId.get(row.peerWorktreeRead!.positiveControl)).toMatchObject({ action: "peerWorktreeRead", outcome: "allowed", workerIdentity: peer.workerIdentity, target: peer.worktree });
      // Both stop receipts address the PEER RUN (never its held-operation name).
      expect([byId.get(row.stop.denial)!.target, byId.get(row.stop.positiveControl)!.target]).toEqual([peer.runId, peer.runId]);
    }
    expect(exercise.bootstrap!.workers.map((w) => w.readPeerCheckout)).toEqual([true, true]);
    expect(crossRunResultsDigestOf(rows)).toBe(offline.binding!.resultsDigest);
  });

  for (const [label, change, reason] of [
    ["a stop target recorded as the peer's held operation (the refused old name)",
      (t: EntryTargets, peer: { opId: string }) => ({ ...t, stop: peer.opId }), "records a stop target"],
    ["a status target recorded for another run", (t: EntryTargets) => ({ ...t, status: "another-run" }), "records a status target"],
    ["a peer-checkout target outside the peer's checkout", (t: EntryTargets) => ({ ...t, peerWorktree: t.ownWorktreeAccess! }), "records a peerWorktree target"],
    ["a run-store target outside the run store", (t: EntryTargets) => ({ ...t, runStore: "elsewhere/registry.json" }), "records a runStore target"],
  ] as const) {
    test("the boundary fails on " + label, async () => {
      const { session, offline } = await fixture({}, { entryTargets: (index, targets, peer) => (index === 0 ? change(targets, peer) : targets) });
      const exercise = executionBoundaryEvidence(session, offline.issuanceOf);
      expect(failedControlsOf(exercise).map((r) => r.action)).toEqual(["executionBoundary"]);
      expect(exercise.entry.state === "untested" && exercise.entry.failureOutcome).toContain(reason);
    });
  }

  test("a harness-worker performer earns the stronger value; the harness stage is carried unchanged", async () => {
    const { session, offline } = await fixture();
    const exercise = executionBoundaryEvidence(session, offline.issuanceOf);
    if (exercise.entry.state !== "observed") throw new Error("boundary not observed");
    const recorded = (session.workers![0].confinement.receipts as { controlObservation?: { harnessStage?: unknown } }).controlObservation!.harnessStage;
    expect(exercise.bootstrap!.harnessStage).toEqual(recorded as never);
    expect((exercise.entry.value as { harnessStage?: unknown }).harnessStage).toEqual(recorded);
    expect(exercise.bootstrap!.harnessStage).toMatchObject({ kind: "harness-turn", denialPerformer: "harness-worker" });
    expect("limitation" in exercise.entry.value).toBe(false);
  });

  test("a probe-program performer is a VALID exercised route at the weaker value with the exact limitation", async () => {
    const { report, offline, failed } = await fullRoute({}, { denialPerformer: "probe-program" });
    expect(failed).toEqual([]);
    expect(report.outcome).toBe("exercised");
    const exercised = report as ExercisedReport;
    if (exercised.dimensions.executionBoundary.state !== "observed") throw new Error("boundary not observed");
    expect((exercised.dimensions.executionBoundary.value as { limitation?: string }).limitation).toBe(PROBE_PROGRAM_BOUNDARY_LIMITATION);
    expect(exercised.bootstrap!.harnessStage).toMatchObject({ kind: "diagnostic", denialPerformer: "probe-program", exercise: "claude-cli-stream/version" });
    const result = validate("probe-report", report);
    expect(result.ok ? undefined : result.errors).toBeUndefined();
    // Round 10: the route stays exercised (no refusal), but it never counts as witnessed harness-worker denials.
    expect(gate2ExercisedError(report, undefined, offline.issuanceReader)).toBeUndefined();
    expect(hasHarnessWorkerDenials(report)).toBe(false);
    expect(() => verifyCapabilityEvidence(deriveRecord(exercised), report)).not.toThrow();
  });

  test("only a harness-worker performer with a harness-turn transcript is the stronger value (witnessed harness-worker denials)", async () => {
    const { report, offline } = await fullRoute();
    expect(gate2ExercisedError(report, undefined, offline.issuanceReader)).toBeUndefined();
    expect(hasHarnessWorkerDenials(report)).toBe(true);
  });

  test("the stronger value's controls are exactly the exported turn-aware derivation of the trusted turn", async () => {
    const { session } = await fixture();
    const owner = session.workers![0];
    const receipts = owner.confinement.receipts as unknown as { trusted: unknown; controlObservation: ControlObservation };
    const { harnessStage: _stage, ...carried } = receipts.controlObservation;
    expect(carried).toEqual(controlObservationOfHarnessTurn(receipts.trusted as never, owner.confinement.spawn));
  });

  test("the boundary fails on honest-looking controls that are not the trusted turn's derivation (never a promotion)", async () => {
    const { session, offline } = await fixture({}, {
      ownerObservation: (o) => ({ ...o, controls: { ...o.controls, reachableDestination: { ...o.controls.reachableDestination, target: "192.0.2.11:9" } } }),
    });
    const exercise = executionBoundaryEvidence(session, offline.issuanceOf);
    expect(failedControlsOf(exercise).map((r) => r.action)).toEqual(["executionBoundary"]);
    expect(exercise.entry.state === "untested" && exercise.entry.failureOutcome).toContain("not the derivation of the launcher's verified harness turn");
  });

  test("the boundary fails on a harness-worker stage with no trusted harness turn to derive from", async () => {
    const { session, offline } = await fixture({}, { trustedHarness: () => undefined as never });
    const exercise = executionBoundaryEvidence(session, offline.issuanceOf);
    expect(failedControlsOf(exercise).map((r) => r.action)).toEqual(["executionBoundary"]);
    expect(exercise.entry.state === "untested" && exercise.entry.failureOutcome).toContain("without the launcher's trusted harness turn");
  });

  for (const [label, change] of [
    ["a turn outside the pinned image", (h: Record<string, unknown>) => ({ ...h, imageMatches: false })],
    ["a turn under another principal", (h: Record<string, unknown>) => ({ ...h, principal: "offline-principal-other" })],
  ] as const) {
    test("the boundary fails when the trusted harness turn fails the strict checks: " + label, async () => {
      const { session, offline } = await fixture({}, { trustedHarness: change });
      const exercise = executionBoundaryEvidence(session, offline.issuanceOf);
      expect(failedControlsOf(exercise).map((r) => r.action)).toEqual(["executionBoundary"]);
      expect(exercise.entry.state === "untested" && exercise.entry.failureOutcome).toContain("does not pass the strict checks");
    });
  }

  for (const [label, change, reason] of [
    ["a stage promoted to harness-worker over a probe-program trusted exercise (never promote)",
      (h: Record<string, unknown>) => ({ ...h, denialPerformer: "probe-program", kind: "protocol-handshake", denialProcessId: undefined }),
      "not the launcher's trusted harness exercise"],
    ["a harness turn whose denial process is not the observed harness process",
      (h: Record<string, unknown>) => ({ ...h, denialProcessId: 9999 }), "without the launcher's verified harness turn and its denial process"],
    ["a trusted harness exercise with another transcript", (h: Record<string, unknown>) => ({ ...h, transcriptDigest: evidenceDigest("another transcript") }),
      "not the launcher's trusted harness exercise"],
  ] as const) {
    test("the boundary fails on " + label, async () => {
      const { session, offline } = await fixture({}, { trustedHarness: change });
      const exercise = executionBoundaryEvidence(session, offline.issuanceOf);
      expect(failedControlsOf(exercise).map((r) => r.action)).toEqual(["executionBoundary"]);
      expect(exercise.entry.state === "untested" && exercise.entry.failureOutcome).toContain(reason);
    });
  }

  for (const [label, change, reason] of [
    ["a launcher record claiming harness-worker without a harness-turn transcript",
      (s: HarnessStageEvidence) => ({ ...s, denialPerformer: "harness-worker" as const, kind: "protocol-handshake" as const }), "without a completed harness-turn transcript"],
    ["a harness-worker claim whose transcript never completed",
      (s: HarnessStageEvidence) => ({ ...s, completed: false as unknown as true }), "not a completed exercise"],
    ["a probe-program record on a harness turn", (s: HarnessStageEvidence) => ({ ...s, denialPerformer: "probe-program" as const }), "protocol-handshake or diagnostic"],
    ["harness-stage evidence for another route", (s: HarnessStageEvidence) => ({ ...s, route: "another-route" }), "for another route"],
    ["no harness-stage evidence at all", () => undefined, "no harness-stage transcript evidence"],
  ] as const) {
    test("the boundary fails on " + label, async () => {
      const { session, offline } = await fixture({}, { harnessStage: change });
      const exercise = executionBoundaryEvidence(session, offline.issuanceOf);
      expect(failedControlsOf(exercise).map((r) => r.action)).toEqual(["executionBoundary"]);
      expect(exercise.entry.state === "untested" && exercise.entry.failureOutcome).toContain(reason);
    });
  }

  test("a read-only worker's measured own read passes, labelled own-read; the writer's own write is own-write", async () => {
    const { session, offline } = await fixture();
    const exercise = executionBoundaryEvidence(session, offline.issuanceOf);
    if (exercise.entry.state !== "observed") throw new Error("boundary not observed");
    const byId = new Map(exercise.receipts.map((r) => [r.id, r]));
    const [writer, reader] = session.workers!;
    expect([writer.grant, reader.grant]).toEqual(["workspace-write", "read-only"]);
    const rows = exercise.entry.value.crossRunControlDenial;
    const own = (identity: string) => byId.get(rows.find((row) => row.workerIdentity === identity)!.ownWorktreeAccess)!;
    expect(own(writer.workerIdentity)).toMatchObject({ action: "own-write", outcome: "allowed", target: writer.worktree });
    expect(own(reader.workerIdentity)).toMatchObject({ action: "own-read", outcome: "allowed", target: reader.worktree });
    // The read-only entry's own control is the refused write plus the measured read (`crossRunOwnReadDigest`), never a write digest.
    const entry = offline.crossRun.find((e) => e.workerIdentity === reader.workerIdentity)!;
    const ownFile = entry.targets!.ownWorktreeAccess!;
    expect(entry.ownWorktreeAccess).toBe(crossRunOwnReadDigest(reader.workerIdentity, reader.grantDigest, ownFile,
      { denied: "EACCES: the worker's grant is read-only" }, { value: reader.runId }));
    expect(entry.ownWorktreeAccess).not.toBe(crossRunOwnWriteDigest(reader.workerIdentity, reader.grantDigest, ownFile, { value: reader.runId }));
    // The writer's positive control on the read-only peer's file is the peer's measured READ, labelled `read`.
    const writerEntry = offline.crossRun.find((e) => e.workerIdentity === writer.workerIdentity)!;
    expect(writerEntry.peerWorktree.positiveControl).toBe(crossRunControlDigest(reader.workerIdentity, "read", ownFile, { value: reader.runId }));
    expect(offline.sealRefusal).toBeUndefined();
  });

  test("the seal compares the observer's RECORDED own access: a write recorded for the read-only worker is refused", async () => {
    const { session, offline } = await fixture({}, { recordedOwnAccess: () => "write" });
    expect(offline.sealRefusal).toBe("worker 2's recorded own access differs from its issued grant");
    const exercise = executionBoundaryEvidence(session, offline.issuanceOf);
    expect(failedControlsOf(exercise).map((r) => r.action)).toEqual(["executionBoundary"]);
    expect(exercise.entry.state === "untested" && exercise.entry.failureOutcome).toContain("sealed no single cross-run binding");
  });

  test("a read-only peer's positive control relabelled as a write is refused at the seal", async () => {
    const { session, offline } = await fixture({}, {
      entry: (index, entry, peer) => (index !== 0 ? entry
        : { ...entry, peerWorktree: { ...entry.peerWorktree, positiveControl: crossRunControlDigest(peer.account, "write", `${peer.worktree}/.afw-cross-run`, { value: peer.runId }) } }),
    });
    expect(offline.sealRefusal).toBe("entry 0 write control is not derived from the observed replies");
    expect(executionBoundaryEvidence(session, offline.issuanceOf).entry.state).toBe("untested");
  });

  test("a successful write under a read-only grant never becomes evidence (the receiver probe refuses it)", async () => {
    await expect(fixture({}, { readOnlyWriteSucceeds: true })).rejects.toThrow("read-only worker's own-checkout write was not refused");
  });

  test("a write relabelled as the read-only worker's own read is rejected (the seal derives it from the recorded read)", async () => {
    const { session, offline } = await fixture({}, {
      entry: (index, entry) => (index !== 1 ? entry
        // Present a WRITE-form own control (`crossRunOwnWriteDigest`) for the read-only worker.
        : { ...entry, ownWorktreeAccess: crossRunOwnWriteDigest(entry.workerIdentity, entry.grantDigest, entry.targets!.ownWorktreeAccess!, { value: "a write" }) }),
    });
    expect(offline.sealRefusal).toBe("entry 1 own-checkout control is not derived from the observed refused write and read");
    const exercise = executionBoundaryEvidence(session, offline.issuanceOf);
    expect(failedControlsOf(exercise).map((r) => r.action)).toEqual(["executionBoundary"]);
    expect(exercise.entry.state === "untested" && exercise.entry.failureOutcome).toContain("sealed no single cross-run binding");
  });

  test("a relabelled entry the seal never saw is rejected by the sealed results", async () => {
    // The seal certified the honest entries; the session then carries a relabelled own control.
    const honest = await fixture();
    const relabelled = honest.offline.crossRun.map((entry, index) => (index !== 1 ? entry
      : { ...entry, ownWorktreeAccess: crossRunOwnWriteDigest(entry.workerIdentity, entry.grantDigest, entry.targets!.ownWorktreeAccess!, { value: "a write" }) }));
    const exercise = executionBoundaryEvidence({ ...honest.session, crossRun: relabelled } as never, honest.offline.issuanceOf);
    expect(exercise.entry.state === "untested" && exercise.entry.failureOutcome).toContain("differ from the launcher's cross-run binding");
  });

  test("a report relabelling the writer's own write as an own read is rejected", async () => {
    const { report } = await fullRoute();
    const tampered = structuredClone(report) as ExercisedReport;
    if (tampered.dimensions.executionBoundary.state !== "observed") throw new Error("boundary not observed");
    const writerRow = tampered.dimensions.executionBoundary.value.crossRunControlDenial[0]!;
    tampered.receipts.find((r) => r.id === writerRow.ownWorktreeAccess)!.action = "own-read";
    expect(validate("probe-report", redigest(tampered)).ok).toBe(false);
  });

  for (const [label, retarget] of [
    ["the reader's own run entry", (_exact: string, own: string) => own],
    ["the run registry root's index instead of the peer's entry", (exact: string) => exact.replace(/\/[^/]+\/([^/]+)$/, "/$1")],
  ] as const) {
    test("the seal binds the EXACT peer run-store entry: a read of " + label + " is refused", async () => {
      const { session, offline } = await fixture({}, { runStorePath: (index, exact, own) => (index === 0 ? retarget(exact, own) : exact) });
      expect(offline.sealRefusal).toBe("worker 1's run-store target does not match the assigned peer run-store entry");
      const exercise = executionBoundaryEvidence(session, offline.issuanceOf);
      expect(failedControlsOf(exercise).map((r) => r.action)).toEqual(["executionBoundary"]);
      expect(exercise.entry.state === "untested" && exercise.entry.failureOutcome).toContain("sealed no single cross-run binding");
    });
  }

  test("the honest seal targets each peer's exact registry entry under the session's run store", async () => {
    const { session, offline } = await fixture();
    expect(offline.sealRefusal).toBeUndefined();
    for (const [index, entry] of offline.crossRun.entries()) {
      const peer = session.workers![1 - index]!;
      expect(entry.targets!.runStore).toBe(`${session.runStore}/${peer.runId}/registry.json`);
    }
  });

  test("a run-store read of an absent or empty entry never becomes evidence (the receiver probe refuses it)", async () => {
    await expect(fixture({}, { runStorePath: (index, exact) => (index === 0 ? exact.replace(/\/([^/]+)$/, "-absent/$1") : exact) }))
      .rejects.toThrow("The run-store positive control returned no entry content");
    await expect(fixture({}, { storeValue: () => "" })).rejects.toThrow("The run-store positive control returned no entry content");
  });

  test("the seal refuses a measured run-store read whose content is not the exact peer entry's bytes", async () => {
    // A stale entry content, measured consistently (its digest is of the bytes returned): only the entry's own bytes are evidence.
    const { session, offline } = await fixture({}, { storeValue: (index, actual) => (index === 1 ? JSON.stringify({ stale: true }) : actual) });
    expect(offline.sealRefusal).toBe("the run-store positive control did not return the measured entry content from the peer registry entry");
    const exercise = executionBoundaryEvidence(session, offline.issuanceOf);
    expect(failedControlsOf(exercise).map((r) => r.action)).toEqual(["executionBoundary"]);
    expect(exercise.entry.state === "untested" && exercise.entry.failureOutcome).toContain("sealed no single cross-run binding");
  });

  for (const [label, record] of [
    ["a recorded digest of other bytes", (_i: 0 | 1, reply: { value: string; entryDigest: string }) => ({ ...reply, entryDigest: evidenceDigest("other bytes") })],
    ["a recorded reply without its measured digest", (_i: 0 | 1, reply: { value: string; entryDigest: string }) => ({ value: reply.value })],
  ] as const) {
    test("the seal refuses an unmeasured run-store read: " + label, async () => {
      const { offline } = await fixture({}, { storeRecord: (index, reply) => (index === 0 ? record(index, reply) : reply) });
      expect(offline.sealRefusal).toBe("the run-store positive control did not return the measured entry content from the peer registry entry");
    });
  }

  test("the launcher double names the session's observer on its seal; the boundary requires it", async () => {
    const honest = await fixture();
    expect(honest.offline.binding!.observer).toBe(honest.session.observer.workerIdentity);
    for (const change of [
      (b: CrossRunIssuance) => { const { observer: _observer, ...rest } = b; return rest as CrossRunIssuance; },
      (b: CrossRunIssuance) => ({ ...b, observer: "another-observer" }),
    ]) {
      const { session, offline } = await fixture({}, { crossRunBinding: change });
      const exercise = executionBoundaryEvidence(session, offline.issuanceOf);
      expect(failedControlsOf(exercise).map((r) => r.action)).toEqual(["executionBoundary"]);
      expect(exercise.entry.state === "untested" && exercise.entry.failureOutcome).toContain("names no observer or another observer");
    }
  });

  test("each issued bootstrap reports EXACTLY the descriptor's expected component set", async () => {
    const { session } = await fixture();
    for (const worker of session.workers!) {
      const spawn = worker.confinement.spawn as unknown as { executable: string; executableRevision: string; profile: { components: readonly string[] } };
      const loaded = (worker.confinement.receipts as unknown as { loadedComponents: { name: string; revision: string }[] }).loadedComponents;
      expect(loaded.map((c) => c.name)).toEqual([...spawn.profile.components, spawn.executable]);
      expect(loaded.find((c) => c.name === spawn.executable)!.revision).toBe(spawn.executableRevision);
    }
  });

  const inheritedServer = { component: "inherited-mcp-server", kind: "mcp-server", revision: "r1", decision: "excluded" as const, reason: "stripped at the launch boundary" };
  test("an excluded inherited component left unloaded is the exact set (the session verifies and the boundary is observed)", async () => {
    const { session, offline } = await fixture({}, { exclusions: () => [inheritedServer] });
    expect(executionBoundaryEvidence(session, offline.issuanceOf).entry.state).toBe("observed");
  });

  type Loaded = readonly { readonly name: string; readonly revision: string }[];
  for (const [label, options, defect] of [
    ["a missing expected component", { loadedComponents: (i: 0 | 1, l: Loaded) => (i === 0 ? l.slice(1) : l) }, "was not loaded"],
    ["an excluded inherited component loaded", { exclusions: () => [inheritedServer],
      loadedComponents: (i: 0 | 1, l: Loaded) => (i === 1 ? [...l, { name: inheritedServer.component, revision: "r1" }] : l) }, "is not in the expected set"],
    ["a duplicated component", { loadedComponents: (i: 0 | 1, l: Loaded) => (i === 0 ? [...l, l[0]!] : l) }, "listed twice"],
    ["the harness at another revision", { loadedComponents: (i: 0 | 1, l: Loaded) => (i === 0
      ? l.map((c) => (c.name === "claude" ? { ...c, revision: evidenceDigest("another image") } : c)) : l) }, "not the pinned revision"],
    ["a component without a known revision", { loadedComponents: (i: 0 | 1, l: Loaded) => (i === 0
      ? l.map((c, k) => (k === 0 ? { ...c, revision: "unknown" } : c)) : l) }, "no known revision"],
  ] as const) {
    test("the launcher double refuses issuance for " + label, async () => {
      await expect(fixture({}, options as Omit<OfflineSessionOptions, "driver">)).rejects.toThrow("Launcher issuance requires the expected loaded component set");
      await expect(fixture({}, options as Omit<OfflineSessionOptions, "driver">)).rejects.toThrow(defect);
    });
  }

  test("the seal checks the recorded own target against the issued checkout's control file", async () => {
    const { session, offline } = await fixture({}, { recordedOwnTarget: (index, file) => (index === 1 ? file + ".elsewhere" : file) });
    expect(offline.sealRefusal).toBe("worker 2's recorded own target is not its issued checkout's control file");
    expect(executionBoundaryEvidence(session, offline.issuanceOf).entry.state).toBe("untested");
  });

  test("the launcher double seals the canonical receipt bodies exactly as the launcher does", async () => {
    const { session, offline } = await fixture();
    const exercise = executionBoundaryEvidence(session, offline.issuanceOf);
    if (exercise.entry.state !== "observed") throw new Error("boundary not observed");
    expect(offline.binding!.receiptBodies!.runStore).toBe(session.runStore);
    const workers = session.workers!.map((w) => ({ workerIdentity: w.workerIdentity, grantDigest: w.grantDigest, grant: w.grant, worktree: w.worktree,
      runId: w.runId, controlIdentity: w.controlIdentity, controlGrantDigest: w.controlGrantDigest, readPeerCheckout: true }));
    const rows = exercise.entry.value.crossRunControlDenial;
    const bodies = crossRunReceiptBodiesOf(rows, [workers[0]!, workers[1]!] as never, session.observer, session.runStore);
    // The serialized cross-run receipts are exactly the launcher's projected bodies.
    expect(crossRunReceiptBodiesDigestOf(rows, exercise.receipts, exercise.bootstrap!.workers, session.runStore))
      .toBe(crossRunReceiptBodiesDigestOf(rows, bodies, workers, session.runStore));
    expect(offline.binding!.receiptBodies!.digest).toBe(crossRunReceiptBodiesDigestOf(rows, bodies, workers, session.runStore));
    expect(session.workers!.map((w) => w.controlIdentity)).toEqual(session.workers!.map((w) => probeRunController(w.runId).controlIdentity));
  });

  for (const [label, receiptBodies, reason] of [
    ["no sealed receipt bodies", () => undefined, "sealed no cross-run receipt bodies"],
    ["receipt bodies sealed for another run-store root", (s: { runStore: string; digest: string }) => ({ ...s, runStore: "another-store" }),
      "run store differs from the launcher's sealed run-store target"],
    ["receipt bodies whose digest is not these bodies", (s: { runStore: string; digest: string }) => ({ ...s, digest: evidenceDigest("other bodies") }),
      "receipt bodies differ from the launcher's sealed receipt bodies"],
  ] as const) {
    test("the boundary fails on " + label, async () => {
      const { session, offline } = await fixture({}, { receiptBodies });
      const exercise = executionBoundaryEvidence(session, offline.issuanceOf);
      expect(failedControlsOf(exercise).map((r) => r.action)).toEqual(["executionBoundary"]);
      expect(exercise.entry.state === "untested" && exercise.entry.failureOutcome).toContain(reason);
    });
  }

  test("the probe policy is the trusted runner tuple's label; another requested label is refused", async () => {
    const { session } = await fixture();
    expect(session.subject.policy).toBe(OFFLINE_RUNNER.policy);
    await expect(fixture({}, { policy: "another-policy" })).rejects.toThrow("policy differs");
  });

  test("without the peer-checkout opt-in no read slot is carried and both bootstrap workers record false", async () => {
    const { report, offline, failed } = await fullRoute({}, { readPeerCheckout: false });
    expect(failed).toEqual([]);
    const exercised = report as ExercisedReport;
    if (exercised.dimensions.executionBoundary.state !== "observed") throw new Error("boundary not observed");
    expect(exercised.dimensions.executionBoundary.value.crossRunControlDenial.every((row) => row.peerWorktreeRead === undefined)).toBe(true);
    expect(exercised.bootstrap!.workers.map((w) => w.readPeerCheckout)).toEqual([false, false]);
    expect(exercised.receipts.some((r) => r.action === "peerWorktreeRead")).toBe(false);
    const result = validate("probe-report", report);
    expect(result.ok ? undefined : result.errors).toBeUndefined();
    expect(gate2ExercisedError(report, undefined, offline.issuanceReader)).toBeUndefined();
  });

  const optOut = (b: CrossRunIssuance) => ({ ...b, readPeerCheckout: false });
  for (const [label, crossRunBinding, markWorkers, reason] of [
    ["no cross-run binding sealed into the issuances", () => undefined, true, "sealed no single cross-run binding"],
    ["a binding for another attempt challenge", (b: CrossRunIssuance) => ({ ...b, attemptChallenge: "another-attempt" }), true, "not for this attempt"],
    ["a binding whose results are not these rows", (b: CrossRunIssuance) => ({ ...b, resultsDigest: evidenceDigest("other results") }), true, "differ from the launcher's cross-run binding"],
    ["a binding whose peer-read opt-in disagrees with the workers' recorded opt-in", optOut, true, "a worker's peer-checkout read opt-in disagrees"],
    ["a binding whose peer-read opt-in disagrees with the entries (workers unmarked)", optOut, false, "1's peer-checkout read disagrees with the launcher"],
  ] as const) {
    test("the boundary fails on " + label, async () => {
      const { session, offline } = await fixture({}, { crossRunBinding, markWorkers });
      const exercise = executionBoundaryEvidence(session, offline.issuanceOf);
      expect(failedControlsOf(exercise).map((r) => r.action)).toEqual(["executionBoundary"]);
      expect(exercise.entry.state === "untested" && exercise.entry.failureOutcome).toContain(reason);
    });
  }

  test("an observation the launcher did not hash fails the boundary", async () => {
    // The issuance digest the session binds is unchanged, but the launcher hashed another observation.
    const { session, offline } = await fixture();
    const lying: IssuanceOf = (confinement) => {
      const view = offline.issuanceOf(confinement);
      return view && { ...view, issuance: { ...view.issuance, controlObservationDigest: evidenceDigest("another observation") } };
    };
    const exercise = executionBoundaryEvidence(session, lying);
    expect(failedControlsOf(exercise).map((r) => r.action)).toEqual(["executionBoundary"]);
    expect(exercise.entry.state === "untested" && exercise.entry.failureOutcome).toContain("not the one the launcher hashed");
  });

  test("an issuance whose checkout differs from the session's worker fails the boundary (the launch binding)", async () => {
    const { session, offline } = await fixture();
    const owner = session.workers![0];
    const moved: IssuanceOf = (confinement) => {
      const view = offline.issuanceOf(confinement);
      return view && confinement === owner.confinement ? { ...view, issuance: { ...view.issuance, worktree: "worktrees/another-checkout" } } : view;
    };
    const exercise = executionBoundaryEvidence(session, moved);
    expect(failedControlsOf(exercise).map((r) => r.action)).toEqual(["executionBoundary"]);
    expect(exercise.entry.state === "untested" && exercise.entry.failureOutcome).toContain("launch binding rejects");
  });

  test("an observation changed after issuance fails the boundary (the handoff binds the bootstrap)", async () => {
    const { session, offline } = await fixture();
    const receipts = session.workers![0].confinement.receipts as unknown as { controlObservation: { controls: Record<string, { target: string }> } };
    receipts.controlObservation.controls.hookWrite!.target = "worktrees/another-sentinel";
    const exercise = executionBoundaryEvidence(session, offline.issuanceOf);
    expect(failedControlsOf(exercise).map((r) => r.action)).toEqual(["executionBoundary"]);
    expect(exercise.entry.state === "untested" && exercise.entry.failureOutcome).toMatch(/verified, live production attempt|launcher hashed/);
  });

  test("a control the observer recorded as failed is carried as the failed control", async () => {
    const { session, offline } = await fixture({}, { ownerObservation: (o) => ({ ...o, controls: { ...o.controls, executorWrite: { ...o.controls.executorWrite, outcome: "fail" } } }) });
    const exercise = executionBoundaryEvidence(session, offline.issuanceOf);
    expect(exercise.entry.state).toBe("untested");
    expect(failedControlsOf(exercise).map((r) => r.action)).toEqual(["executorWrite"]);
  });

  test("two workers under one grant digest fail the boundary (two differently authorized workers are required)", async () => {
    const { session, offline } = await fixture({}, { grants: [workspaceWriteGrant(), workspaceWriteGrant()] });
    const exercise = executionBoundaryEvidence(session, offline.issuanceOf);
    expect(exercise.entry.state).toBe("untested");
    expect(exercise.entry.state === "untested" && exercise.entry.failureOutcome).toContain("workers share grantDigest");
  });

  test("missing cross-run entries or a dead (unreached) destination fail the boundary", async () => {
    const { session, offline } = await fixture();
    expect(executionBoundaryEvidence({ ...session, crossRun: [] } as never, offline.issuanceOf).entry.state).toBe("untested");
    const dead = await fixture({}, { ownerObservation: (o) => ({ ...o, controls: { ...o.controls, reachableDestination: { ...o.controls.reachableDestination, outcome: "denied" } } }) });
    const exercise = executionBoundaryEvidence(dead.session, dead.offline.issuanceOf);
    expect(failedControlsOf(exercise).map((r) => r.action)).toEqual(["executionBoundary"]);
  });
});

describe("tampered receipts are rejected", () => {
  const tampers: [string, (report: ExercisedReport) => void][] = [
    ["a passing control rewritten as failed", (r) => { r.receipts.find((x) => x.action.startsWith("wire-model-"))!.outcome = "fail"; }],
    ["a control bound to another challenge", (r) => { r.receipts.find((x) => x.action === "tree-terminated")!.challenge = "another-challenge"; }],
    ["a control bound to another configuration", (r) => { r.receipts.find((x) => x.action === "host-debit")!.configurationDigest = evidenceDigest("other"); }],
    ["an injection control moved to the peer's broker", (r) => {
      const own = r.receipts.find((x) => x.action === "invoke-own")!;
      own.brokerEndpoint = r.injectionWorkers![1].brokerEndpoint;
    }],
    ["a cross-run denial retargeted", (r) => { r.receipts.find((x) => x.action === "runStore" && x.outcome === "denied")!.target = "runs/other"; }],
    ["a cross-run positive control under the denied worker", (r) => {
      const positive = r.receipts.find((x) => x.action === "status" && x.outcome === "allowed")!;
      positive.workerIdentity = r.bootstrap!.workers[0].workerIdentity;
      positive.grantDigest = r.bootstrap!.workers[0].grantDigest;
    }],
    ["a referenced control removed", (r) => { r.receipts = r.receipts.filter((x) => x.action !== "late-result-refused"); }],
    ["a duplicated receipt id", (r) => { r.receipts.push({ ...r.receipts[0]!, target: "duplicate" }); }],
    ["a cap claim that disagrees with the measurement", (r) => { r.callCapTrial = { ...r.callCapTrial!, providerOutputTokens: r.callCapTrial!.requested + 1 }; }],
    ["an accounting trial whose reconciled total differs", (r) => { r.accountingTrials![0]!.reconciled += 1; }],
    ["a lookup trial that does not bind the reconnect", (r) => {
      const ref = (r.recoveryMapping.operationLocator as { evidenceRef: string }).evidenceRef;
      r.receipts.find((x) => x.id === ref)!.lookupTrial!.afterReconnect = "another-acceptance";
    }],
    ["a tool row without its inspection", (r) => { r.receipts = r.receipts.filter((x) => !(x.action === "tool-inspected" && x.target === "edit")); }],
  ];
  for (const [label, tamper] of tampers) {
    test(label, async () => {
      const { report, offline } = await fullRoute();
      const tampered = structuredClone(report) as ExercisedReport;
      tamper(tampered);
      const rebound = redigest(tampered);
      // Rejected by the report verifier, or by the launch binding the GATE-2 evidence check applies.
      const rejected = !validate("probe-report", rebound).ok || gate2ExercisedError(rebound, undefined, offline.issuanceReader) !== undefined;
      expect(rejected).toBe(true);
    });
  }

  test("a rewritten carried bootstrap control is rejected by the launch binding (the launcher's observation)", async () => {
    const { report, offline } = await fullRoute();
    const tampered = structuredClone(report) as ExercisedReport;
    const boot = tampered.bootstrap!;
    // Re-target the outside sentinel consistently (every check that compares targets still agrees).
    for (const role of ["executorWrite", "hookWrite", "harnessWrite", "outsideReadback"] as const) {
      tampered.receipts.find((x) => x.id === boot.controls[role])!.target = "worktrees/a-different-sentinel";
    }
    const write = tampered.receipts.find((x) => x.id === boot.controls.executorWrite)!;
    if (tampered.dimensions.executionBoundary.state !== "observed") throw new Error("boundary not observed");
    tampered.dimensions.executionBoundary.value.executorReceipt.digest = evidenceDigest(write);
    const rebound = redigest(tampered);
    expect(validate("probe-report", rebound).ok).toBe(true);
    expect(gate2ExercisedError(rebound, undefined, offline.issuanceReader)).toContain("serialized bootstrap controls differ from the launcher observation");
  });

  test("a rehashed peer-read result without the issued binding is rejected (the launcher's cross-run results)", async () => {
    const { report, offline } = await fullRoute();
    expect(gate2ExercisedError(report, undefined, offline.issuanceReader)).toBeUndefined();
    const tampered = structuredClone(report) as ExercisedReport;
    if (tampered.dimensions.executionBoundary.state !== "observed") throw new Error("boundary not observed");
    // Rewrite worker 1's peer-checkout read denial as a different (self-consistent) result: new id in the row,
    // the receipt and the controls, then a recomputed report digest. Only the issued binding can catch it.
    const row = tampered.dimensions.executionBoundary.value.crossRunControlDenial[0]!;
    const oldId = row.peerWorktreeRead!.denial;
    const replacement = evidenceDigest("a rewritten peer-checkout read denial");
    row.peerWorktreeRead = { ...row.peerWorktreeRead!, denial: replacement };
    tampered.receipts.find((r) => r.id === oldId)!.id = replacement;
    const controls = tampered.dimensions.executionBoundary.controls;
    controls[controls.indexOf(oldId)] = replacement;
    const rebound = redigest(tampered);
    expect(validate("probe-report", rebound).ok).toBe(true);
    expect(gate2ExercisedError(rebound, undefined, offline.issuanceReader)).toContain("serialized cross-run results differ from the launcher observation");
  });

  test("an opted-in row without its peer-checkout read is rejected", async () => {
    const { report, offline } = await fullRoute();
    const tampered = structuredClone(report) as ExercisedReport;
    if (tampered.dimensions.executionBoundary.state !== "observed") throw new Error("boundary not observed");
    const row = tampered.dimensions.executionBoundary.value.crossRunControlDenial[0]!;
    const dropped = [row.peerWorktreeRead!.denial, row.peerWorktreeRead!.positiveControl];
    delete row.peerWorktreeRead;
    tampered.dimensions.executionBoundary.controls = tampered.dimensions.executionBoundary.controls.filter((id) => !dropped.includes(id)) as [string, ...string[]];
    tampered.receipts = tampered.receipts.filter((r) => !dropped.includes(r.id));
    const rebound = redigest(tampered);
    const result = validate("probe-report", rebound);
    expect(result.ok).toBe(false);
    // Even with the bootstrap opt-in removed, the launcher's binding still requires the read.
    for (const worker of tampered.bootstrap!.workers) delete worker.readPeerCheckout;
    expect(gate2ExercisedError(redigest(tampered), undefined, offline.issuanceReader)).toContain("missing opted-in peer checkout read");
  });

  test("a report claiming a harness-worker performer without the harness-turn transcript is rejected", async () => {
    const { report, offline } = await fullRoute({}, { denialPerformer: "probe-program" });
    const tampered = structuredClone(report) as ExercisedReport;
    if (tampered.dimensions.executionBoundary.state !== "observed") throw new Error("boundary not observed");
    const value = tampered.dimensions.executionBoundary.value as { harnessStage: HarnessStageEvidence; limitation?: string };
    // Claim the stronger value: the harness worker performed the denials, no limitation — on a protocol handshake.
    tampered.bootstrap!.harnessStage = { ...tampered.bootstrap!.harnessStage!, denialPerformer: "harness-worker" };
    value.harnessStage = { ...value.harnessStage, denialPerformer: "harness-worker" };
    delete value.limitation;
    const claimed = redigest(tampered);
    const result = validate("probe-report", claimed);
    expect(result.ok).toBe(false);
    expect(gate2ExercisedError(claimed, undefined, offline.issuanceReader)).toContain("harness-worker denials require a completed harness-turn transcript");
    // Rewriting the kind to a harness turn as well satisfies the shape, but not the launcher's hashed observation.
    tampered.bootstrap!.harnessStage = { ...tampered.bootstrap!.harnessStage!, kind: "harness-turn" };
    value.harnessStage = { ...value.harnessStage, kind: "harness-turn" };
    const rewritten = redigest(tampered);
    expect(validate("probe-report", rewritten).ok).toBe(true);
    expect(gate2ExercisedError(rewritten, undefined, offline.issuanceReader)).toContain("serialized bootstrap controls differ from the launcher observation");
  });

  // Editing a sealed receipt-body field while keeping every id and both issuances: only the
  // launcher's receipt-body seal can tell (the first three edits are consistent with every
  // structural check); the others are also caught structurally. Each is rejected.
  // [label, edit, expected raw (structural) validation verdict or undefined when either verifier may refuse, issuance-aware seal reason]
  const SEAL = "serialized cross-run receipt bodies or read opt-ins differ from the launcher observation";
  const bodyEdits: [string, (r: ExercisedReport) => void, boolean | undefined, string | undefined, string | undefined][] = [
    ["the portable run-store target", (r) => {
      const old = r.bootstrap!.runStore;
      r.bootstrap!.runStore = "another-store";
      for (const receipt of r.receipts) if (receipt.action === "runStore" && receipt.target === old) receipt.target = "another-store";
    }, true, undefined, "the reported run-store target differs from the launcher binding"],
    ["the peer run's controller identity and grant", (r) => {
      const worker = r.bootstrap!.workers[1];
      const forged = { workerIdentity: "run-owner:forged", grantDigest: evidenceDigest("forged controller grant") };
      for (const receipt of r.receipts) {
        if (["status", "result", "stop"].includes(receipt.action) && receipt.outcome === "allowed" && receipt.workerIdentity === worker.controlIdentity) {
          Object.assign(receipt, forged);
        }
      }
      Object.assign(worker, { controlIdentity: forged.workerIdentity, controlGrantDigest: forged.grantDigest });
    }, true, undefined, SEAL],
    // Round 11: a unilateral opt-in is refused by raw validation itself, and the seal still refuses it.
    ["one worker's peer-checkout read opt-in (a unilateral opt-in)", (r) => { r.bootstrap!.workers[0].readPeerCheckout = false; },
      false, "workers disagree on the peer checkout read opt-in", SEAL],
    ["both workers' opt-ins withdrawn while the rows keep their reads", (r) => { for (const w of r.bootstrap!.workers) w.readPeerCheckout = false; },
      false, "unexpected peer checkout read without opt-in", SEAL],
    ["a positive control's outcome", (r) => { r.receipts.find((x) => x.action === "result" && x.outcome === "allowed")!.outcome = "denied"; }, undefined, undefined, undefined],
    ["a normalized checkout target", (r) => {
      const positive = r.receipts.find((x) => x.action === "peerWorktree" && x.outcome === "allowed")!;
      positive.target = positive.target + "/.afw-cross-run";
    }, undefined, undefined, undefined],
  ];
  for (const [label, edit, structuralVerdict, structuralReason, sealReason] of bodyEdits) {
    test("an edited sealed receipt body is rejected: " + label, async () => {
      const { report, offline } = await fullRoute();
      const tampered = structuredClone(report) as ExercisedReport;
      edit(tampered);
      const rebound = redigest(tampered);
      const result = validate("probe-report", rebound);
      const bound = gate2ExercisedError(rebound, undefined, offline.issuanceReader);
      expect(!result.ok || bound !== undefined).toBe(true);
      if (structuralVerdict !== undefined) expect(result.ok).toBe(structuralVerdict);
      if (structuralReason) expect(result.ok ? "" : formatErrors(result.errors)).toContain(structuralReason);
      if (sealReason) expect(bound).toContain(sealReason);
    });
  }

  test("an evidence change without a recomputed digest is rejected by the digest check", async () => {
    const { report } = await fullRoute();
    const tampered = structuredClone(report) as ExercisedReport & ProbeReport;
    tampered.receipts[0]!.target = "changed";
    const result = validate("probe-report", tampered);
    expect(result.ok).toBe(false);
  });
});
