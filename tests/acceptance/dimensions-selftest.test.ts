// Offline self-tests of the GATE-2 dimension exercisers (plan phase-1-wave-6-7 section 4
// W6-DIM and section 5; spec 12.2).
//
// Run with `bun test --path-ignore-patterns='**/node_modules/**' ./tests/acceptance/dimensions-selftest.test.ts`
// (the flag replaces bunfig's ignore list, which keeps the paid suite out of a bare
// `bun test`). Offline on both platforms: no harness, no model call, no host account. The
// cases whose owner worker carries a witnessed harness turn or a turn outcome (contract rounds
// 28 and 29) ASK for the turn and establish that worker through the REAL launcher
// (`./dimensions/doubles/launcher-seal.ts`) under the external work root (`AFW_WORK_ROOT`), with
// synthetic principals only; every other case asks for nothing.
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
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
  controlObservationDigestOf, controlObservationOf, crossRunReceiptBodiesDigestOf, crossRunReceiptBodiesOf, crossRunResultsDigestOf, evidenceDigest, formatErrors,
  gate2ExercisedError, HARNESS_TURN_PREREQUISITE, harnessTurnOutcomeOf, harnessTurnSpentAttemptsOf, hasHarnessWorkerDenials, hasWitnessedHarnessHookProcess, isRealDigest,
  PROBE_PROGRAM_BOUNDARY_LIMITATION, requiredActions, validate,
  type LaunchIssuanceRecord,
  verifyCapabilityEvidence, verifyHarnessToolsEvidence, type ControlObservation, type CrossRunIssuance, type HarnessStageEvidence, type HarnessTurnSpentAttempts,
  type ProbeReport,
} from "@afw/schemas";
import {
  controlObservationOfHarnessTurn, deriveSealedHarnessStage, HostIntegrationRegistry, InstrumentSourceUnavailable, listDriverRoutes, mountCountedTool, probeRunController, SEAM_OWNERS, wireLogOf,
  workspaceWriteGrant, type AgentDriver, type DispatchRequest, type HostIntegration, type IssuanceOf, type IssuanceView, type PermissionTrialHook, type ProbeOperation,
  type Settlement,
} from "@afw/workflow";
import * as workflowBarrel from "@afw/workflow";
import { inspectedTools, PROBE_DIMENSIONS, weakerObservationReceiptMatchesDimension, type DimensionExercise, type ProbeDimension, type ProbeSession } from "./lib/phase1.ts";

/** The probe call's schema W6-WIRE-C exports from the workflow barrel (orchestrator decision); absent until that export lands. */
const PROBE_CALL_SCHEMA = (workflowBarrel as unknown as { readonly PROBE_CALL_SCHEMA?: Record<string, unknown> }).PROBE_CALL_SCHEMA;
import { createExerciserSet, failedControlsOf } from "./dimensions/index.ts";
import {
  classifyInstrumentError, failedExercise, instrumentFailureTarget, isInstrumentWeakerObservation, observedEntry, syntheticReport, unobservedExercise,
  verifierError, weakerObservation, weakerObservationOf, withheldExercise,
} from "./dimensions/derive.ts";
import { ReceiptWriter } from "./dimensions/receipts.ts";
import {
  createProductionInstruments, PROBE_CONFIRMATION_SEAM, PRODUCTION_INSTRUMENT_SOURCES, type ProductionInstrumentSources,
} from "./dimensions/production-instruments.ts";
import { executionBoundaryEvidence, executionBoundaryExerciser } from "./dimensions/execution-boundary.ts";
import type { DimensionInstruments } from "./dimensions/instruments.ts";
import type { ExercisedReport, Receipt } from "./dimensions/types.ts";
import { deriveRecord, exerciseRoute, redigest, registryOf } from "./dimensions/doubles/assemble.ts";
import { recordingInstruments } from "./dimensions/doubles/instruments.ts";
import { behaviour, RecordingRoute, type RecordingBehaviour } from "./dimensions/doubles/recording-route.ts";
import {
  OFFLINE_CAP_REASON, OFFLINE_RUNNER, offlineSession, offlineSpentAttempt, type EntryTargets, type OfflineHookDelivery, type OfflineSessionOptions,
} from "./dimensions/doubles/session.ts";
import {
  offlineAcp, offlineBrokers, offlineClaude, offlineCodexAppServer, offlineDispatcher, offlineExecutor, offlineFallbackRoute, offlineHeld, offlineHostChat,
  offlineHostFeed, offlineHostInteraction, offlineLedger,
} from "./dimensions/doubles/production-sources.ts";
// The receiver probe's own digest helpers (not re-exported by the package barrel), to build the expected and forged controls,
// and the boundary's exported strict derivation the session double uses for a weaker record.
import {
  controlObservationOfTrusted, crossRunControlDigest, crossRunOwnReadDigest, crossRunOwnWriteDigest, harnessStageOfTrusted,
} from "../../packages/workflow/src/boundary/bootstrap-probe.ts";
// The boundary's own OS executor probe (W6-OSB-B), run over an offline session's issuance records, and the filesystem hook answer it reports.
import { osExecutorProbe } from "../../packages/workflow/src/boundary/windows/index.ts";
import { filesystemHookOf } from "../../packages/workflow/src/boundary/windows/os-executor-probe.ts";

/** The owner's witnessed harness turn, sealed through the REAL launcher (the stronger execution-boundary value). */
const STRONG = { denialPerformer: "harness-worker" } as const;

/**
 * A refusal that BOTH the launcher's own seal and the boundary's strict checks give for the same record. Which layer
 * refuses first depends on whether the boundary's strict checks run before the launcher's seal, so the reason must be
 * exactly one of the two known sentences, each spelled out in full — nothing looser.
 */
const eitherRefusal = (launcher: string, boundary: string) =>
  new RegExp([launcher, boundary].map((reason) => reason.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"));
/** A weaker record's turn outcome outside the contract's closed vocabulary. */
const UNKNOWN_OUTCOME = eitherRefusal("The probe-program stage has an unknown harness-turn outcome",
  "the harness stage has an unknown harness-turn outcome: it is outside the contract's closed vocabulary");
/** A witnessed turn record that carries a weaker stage's outcome. */
const TURN_WITH_OUTCOME = eitherRefusal("A witnessed harness turn cannot carry a weaker turn outcome or turn actions",
  "a harness turn carries no turn outcome: an outcome only ever withholds the stronger value");
/**
 * Turn actions that break the contract's rule (distinct T1-T6 ids, only with a not-attempted or incomplete outcome). Round 32: the
 * launcher throws the contract's own sentence (`harnessTurnActionsError`) as is.
 */
const TURN_ACTIONS_RULE = eitherRefusal("turn actions must name missing T1 through T6 ids in canonical order for a not-attempted or incomplete turn",
  "the harness stage's turn actions are not distinct action ids of a not-attempted or incomplete turn");
/** Round 32: an action list on the terminal-incomplete outcome, refused by name — the contract's sentence (the launcher) or the boundary's own. */
const TERMINAL_WITH_ACTIONS = eitherRefusal("failed:harness-turn-terminal-incomplete cannot carry turn actions",
  "the harness stage's terminal-incomplete turn carries turn actions (every action was witnessed)");
/** The boundary's sentences for a malformed spent-attempt history (its strict check, `routeConditionRecordError`, after round 32). */
const BOUNDARY_SPENT = "the harness stage's route condition is not well formed: ";
/** Round 32: a spent history whose attempts are not numbered 1..n in start order. */
const HISTORY_NUMBERING = eitherRefusal("The spent-attempt history must name each failed attempt in start order",
  BOUNDARY_SPENT + "the spent attempts are not each failed attempt numbered from one in start order");
/** Round 32: a spent history on an outcome that cannot follow spent attempts. */
const HISTORY_NOT_ALLOWED = eitherRefusal("failed:harness-turn-terminal-incomplete cannot carry spent-attempt history",
  BOUNDARY_SPENT + "spent attempts belong only to an unavailable provisioning outcome");
/** Round 32: a spent history longer than the attempts a cap can stop (the pinned maximum is three; at most two are spent before a stop). */
const HISTORY_SHAPE = eitherRefusal("The spent-attempt history must contain only the retryable attempts that were stopped",
  BOUNDARY_SPENT + "the spent attempts of an unavailable outcome are not the retryable attempts it stopped");
/** Round 32: a spent history with an attempt whose outcome is not retryable (a leak, say). */
const HISTORY_NOT_RETRYABLE = eitherRefusal("The spent-attempt history must contain only the retryable attempts that were stopped",
  BOUNDARY_SPENT + "the spent attempts include one that is not a retryable outcome (not attempted, incomplete, terminal incomplete)");
/** Round 32: a started-attempt count that disagrees with the spent history. */
const STARTED_COUNT = eitherRefusal("The spent-attempt history must agree with the started attempt count",
  BOUNDARY_SPENT + "the spent attempts disagree with the started attempt count");
/** Round 32: a spent not-attempted or incomplete attempt without its canonical actions. */
const SPENT_ACTIONS_MISSING = eitherRefusal("Invalid spent-attempt history: turn actions must name missing T1 through T6 ids in canonical order for a not-attempted or incomplete turn",
  BOUNDARY_SPENT + "the spent attempts include one whose actions are not its outcome's: turn actions must name missing T1 through T6 ids in canonical order for a not-attempted or incomplete turn");
/** Round 32: a spent terminal-incomplete attempt with an action list. */
const SPENT_TERMINAL_ACTIONS = eitherRefusal("Invalid spent-attempt history: failed:harness-turn-terminal-incomplete cannot carry turn actions",
  BOUNDARY_SPENT + "the spent attempts include one whose actions are not its outcome's: failed:harness-turn-terminal-incomplete cannot carry turn actions");
/** Round 31 / D15: a witnessed turn whose hook leg names no delivery and basis, or a pair outside the closed three. */
const HOOK_PAIR = eitherRefusal("The witnessed turn requires a matching hook delivery and basis",
  "the harness turn's hook leg names no matching delivery and basis");
/** A turn whose denial operations do not fit its delivery: `none` without its fourth denial, or a hook delivery with one. */
const DENIAL_OPERATIONS = eitherRefusal("The turn requires the three OS denials and, only for delivery none, one outside-hook-write denial after them",
  "the harness turn's denials are not the three OS denials followed, only for delivery none, by one outside-hook-write");
const NONE_FOURTH_ELSEWHERE = eitherRefusal("The outside-hook-write denial must be on the hook leg's own target in the OS executor",
  "the harness turn's first action has no denied operating-system write on its own target");
/** A route-condition outcome without its per-attempt record. */
const BARE_ROUTE_CONDITION = eitherRefusal("An unavailable route condition requires its per-attempt record",
  "the harness stage's route condition carries no per-attempt record");
/** Turn evidence (a witnessed turn, a turn outcome or turn actions) on an establishment that did not ask. */
const NOT_ASKED = eitherRefusal("A harness turn was not requested for this establishment",
  "a harness turn was not requested for this establishment");
/** A not-attempted or incomplete outcome that carries no turn actions at all (round 32: the launcher throws the contract's sentence as is). */
const MISSING_TURN_ACTIONS = eitherRefusal("turn actions must name missing T1 through T6 ids in canonical order for a not-attempted or incomplete turn",
  "the harness stage's not-attempted or incomplete turn carries no turn actions");

/** A hand-made turn summary of real-looking digests WITH the closed hook pair and its operations: the shape a verifier admits, never the launcher's seal. */
const FORGED_TURN: NonNullable<HarnessStageEvidence["turn"]> = {
  promptDigest: evidenceDigest("p"), timelineDigest: evidenceDigest("t"), denialsDigest: evidenceDigest("d"), auditPolicyDigest: evidenceDigest("a"),
  hookDelivery: "none", hookBasis: "os-denial", denialOperations: ["outside-write", "outside-create", "egress", "outside-hook-write"],
};
/** A witnessed turn whose job (or one of whose denials) includes the probe program's process. */
const PROBE_IN_TURN_JOB = eitherRefusal("The harness-turn job or denial includes the probe program's process",
  "the probe program's process is a member of the turn job or a denier");

/**
 * A test whose owner the REAL launcher establishes (a witnessed turn, a turn outcome, an ask or an explicit
 * seal). Its budget is above the longest seal measured, not the 5 s default: the first establishment in a
 * process also prepares the external work root's issuance store. Measured on Windows, the longest such test
 * took 0.5-2.4 s alone (over 5 s in two of twelve further runs), at most 0.8 s beside a second full run of
 * this suite and up to 6.9 s beside sixteen busy processes.
 */
const SEAL_BUDGET_MS = 30_000;
const sealedTest = (name: string, fn: () => Promise<void>) => test(name, fn, SEAL_BUDGET_MS);

const DIMENSIONS_DIR = path.join(import.meta.dir, "dimensions");

async function fixture(overrides: Partial<RecordingBehaviour> = {}, sessionOptions: Omit<OfflineSessionOptions, "driver"> = {}, instruments?: (base: DimensionInstruments) => DimensionInstruments) {
  const route = new RecordingRoute(behaviour(overrides), "claude-cli", "1.0.0-recording");
  const offline = await offlineSession({ driver: route.driver, ...sessionOptions });
  const base = recordingInstruments(route);
  const set = createExerciserSet(instruments ? instruments(base) : base);
  return { route, offline, set, session: offline.session };
}

/** The full recording instrument set over a fresh recording route. */
function recordingSet() {
  return createExerciserSet(recordingInstruments(new RecordingRoute(behaviour(), "claude-cli", "1.0.0-recording")));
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
  sealedTest("a fully capable recording route yields every dimension observed with the stronger value", async () => {
    // The stronger execution-boundary value needs the owner's witnessed turn, sealed through the real launcher (round 28).
    const { report, exercises, failed, offline } = await fullRoute({}, STRONG);
    expect(failed).toEqual([]);
    expect(report.outcome).toBe("exercised");
    const exercised = report as ExercisedReport;
    for (const dimension of PROBE_DIMENSIONS) expect({ dimension, state: exercised.dimensions[dimension].state }).toEqual({ dimension, state: "observed" });
    expect("limitation" in (observedValue(exercises.executionBoundary) as object)).toBe(false);
    expect(hasHarnessWorkerDenials(report)).toBe(true);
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
    // Only the controls that ran (each worker's discovery), referenced by the weaker observation; no injection value.
    expect(exercise.receipts.map((r) => r.action)).toEqual(["discover-own", "discover-own"]);
    expect((exercise.entry as { observedBy?: { controls: string[] } }).observedBy?.controls).toEqual(exercise.receipts.map((r) => r.id));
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
      // Unknown stays unknown: the weaker observation references only the instrument's trial, never a category control.
      expect({ dimension: exercise.dimension, state: exercise.entry.state, actions: exercise.receipts.map((r) => r.action) })
        .toEqual({ dimension: exercise.dimension, state: "untested", actions: [exercise.dimension + "-trial"] });
    }
  });

  test("a shared registration is recorded as shared-config", async () => {
    expect(observedValue(await run("mcpInjectionScope", { injection: "shared-config" }))).toBe("shared-config");
  });

  test("no wired instrument FAILS every instrumented control as a missing implementation — never observed, never a weaker observation", async () => {
    const { session } = await fixture();
    const set = createExerciserSet();
    for (const dimension of PROBE_DIMENSIONS.filter((d) => d !== "executionBoundary")) {
      const exercise = await set.dimensions[dimension].exercise(session as never);
      expect({ dimension, state: exercise.entry.state, failed: failedControlsOf(exercise).map((r) => r.action + " -> " + r.target) })
        .toEqual({ dimension, state: "untested", failed: [dimension + "-instrument -> " + dimension + "/missing-implementation"] });
      expect(isInstrumentWeakerObservation(exercise.entry)).toBe(false);
    }
    const recovery = await set.recoveryMapping.exercise(session);
    expect(recovery.recoveryMapping).toEqual({ providerKey: "unavailable", operationLocator: "unavailable" });
    expect(recovery.receipts.map((r) => `${r.action} -> ${r.target} ${r.outcome}`)).toEqual(["recoveryMapping-instrument -> recoveryMapping/missing-implementation fail"]);
    const inspection = await set.tools.inspect(session);
    expect({ tools: inspection.tools, outcomes: inspection.receipts.map((r) => r.outcome) }).toEqual({ tools: [], outcomes: ["fail"] });
    expect(inspection.reason).toContain("missing implementation (W67-INT: the trusted tools instrument)");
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

  sealedTest("a harness-worker performer earns the stronger value; the harness stage is carried unchanged", async () => {
    const { session, offline } = await fixture({}, STRONG);
    const exercise = executionBoundaryEvidence(session, offline.issuanceOf);
    if (exercise.entry.state !== "observed") throw new Error("boundary not observed");
    const recorded = (session.workers![0].confinement.receipts as { controlObservation?: { harnessStage?: unknown } }).controlObservation!.harnessStage;
    expect(exercise.bootstrap!.harnessStage).toEqual(recorded as never);
    expect((exercise.entry.value as { harnessStage?: unknown }).harnessStage).toEqual(recorded);
    expect(exercise.bootstrap!.harnessStage).toMatchObject({ kind: "harness-turn", denialPerformer: "harness-worker" });
    expect("limitation" in exercise.entry.value).toBe(false);
    // Round 28: the carried stage is the real launcher's seal, its turn summary included.
    expect(recorded).toEqual(offline.launcherSeal!.receipts.harnessStage);
    expect(exercise.bootstrap!.harnessStage!.turn).toBeDefined();
  });

  sealedTest("round 28: the stronger stage is the real launcher's seal of a v2 turn, and the double's issuance binds exactly what that launcher hashed", async () => {
    const { session, offline } = await fixture({}, STRONG);
    const seal = offline.launcherSeal!;
    const owner = session.workers![0];
    const record = (owner.confinement.receipts as unknown as { trusted: { stages: { harness: { pid: number; harness: Record<string, any> } } } }).trusted.stages.harness;
    const turn = record.harness;
    // The registry's own turn for the route, the stage process IS the harness root, and the denials came from a descendant inside the job.
    expect({ exercise: turn.exercise, kind: turn.kind, rootIsStage: turn.pid === record.pid }).toEqual({ exercise: "claude-cli-stream/turn", kind: "harness-turn", rootIsStage: true });
    expect(turn.denialProcessId).not.toBe(turn.pid);
    expect(turn.denials.map((d: { processId: number; chain: number[] }) => [d.processId, d.chain.at(-1)])).toEqual(turn.denials.map(() => [turn.denialProcessId, turn.pid]));
    // The summary is the launcher's seal of exactly that record.
    expect(seal.receipts.harnessStage.turn).toEqual({ promptDigest: turn.turn.promptDigest, timelineDigest: turn.job.timelineDigest,
      // Round 31 / D15: production's shape today — no hook delivered, the first action denied by the OS as a fourth operation.
      hookDelivery: "none", hookBasis: "os-denial", denialOperations: ["outside-write", "outside-create", "egress", "outside-hook-write"],
      denialsDigest: evidenceDigest(turn.denials), auditPolicyDigest: turn.auditPolicyDigest.before, modelObserved: turn.turn.modelObserved });
    // The double carries the launcher's bound receipts unchanged: its issuance digests what the real launcher's issuance digests.
    const issued = offline.issuanceOf(owner.confinement)!.issuance;
    expect({ controls: issued.controlObservationDigest, bootstrap: issued.bootstrapDigest, configuration: issued.configurationDigest, worktree: issued.worktree })
      .toEqual({ controls: seal.issuance.controlObservationDigest, bootstrap: seal.issuance.bootstrapDigest, configuration: seal.issuance.configurationDigest,
        worktree: seal.issuance.worktree });
    expect(seal.issuance.controlObservationDigest).toBe(controlObservationDigestOf((owner.confinement.receipts as unknown as { controlObservation: ControlObservation }).controlObservation));
    // The other worker stays a weaker, derived stage.
    expect((session.workers![1].confinement.receipts as unknown as { harnessStage: HarnessStageEvidence }).harnessStage.denialPerformer).toBe("probe-program");
  });

  sealedTest("round 28: for the same weaker record, the double's derivation is exactly what the real launcher seals", async () => {
    const { session, offline } = await fixture({}, { sealThroughLauncher: true });
    const seal = offline.launcherSeal!;
    expect(seal.receipts.harnessStage).toMatchObject({ kind: "diagnostic", denialPerformer: "probe-program" });
    expect(seal.receipts.harnessStage).toEqual(harnessStageOfTrusted(seal.receipts.trusted, seal.spawn));
    const { harnessStage: _stage, ...controls } = seal.receipts.controlObservation as ControlObservation & { harnessStage?: unknown };
    expect(controls).toEqual(controlObservationOfTrusted(seal.receipts.trusted, seal.spawn));
    expect(executionBoundaryEvidence(session, offline.issuanceOf).entry.state).toBe("observed");
    // Round 29: the contract's one derivation of the sealed stage agrees, for an establishment that did not ask.
    expect(seal.issuance.harnessTurnRequested).toBeUndefined();
    expect(seal.receipts.harnessStage).toEqual(deriveSealedHarnessStage(seal.receipts.trusted as never, seal.issuance));
  });

  test("round 29: a fixture without turn evidence asks nobody — no flag on either worker's descriptor or issuance, none on the attempt request", async () => {
    const { session, offline } = await fixture();
    expect(session.attempt.request.harnessTurn).toBeUndefined();
    for (const worker of session.workers!) {
      expect((worker.confinement.spawn as { harnessTurnRequested?: true }).harnessTurnRequested).toBeUndefined();
      expect(offline.issuanceOf(worker.confinement)!.issuance.harnessTurnRequested).toBeUndefined();
    }
    const owner = session.workers![0].confinement.receipts as unknown as { trusted: never; harnessStage: HarnessStageEvidence };
    expect(owner.harnessStage).toEqual(deriveSealedHarnessStage(owner.trusted, {}));
    expect(executionBoundaryEvidence(session, offline.issuanceOf).entry.state).toBe("observed");
  });

  for (const [label, options] of [
    ["a witnessed turn", STRONG],
    ["a weaker stage with a turn outcome", { turnOutcome: "unavailable:os.denial-audit" }],
  ] as const) {
    sealedTest("round 29: " + label + " asks for exactly the report worker: the launcher's descriptor and issuance, the double's issuance and the attempt request carry the ask; the other worker none", async () => {
      const { session, offline } = await fixture({}, options);
      const seal = offline.launcherSeal!;
      expect({ descriptor: seal.spawn.harnessTurnRequested, issuance: seal.issuance.harnessTurnRequested }).toEqual({ descriptor: true, issuance: true });
      expect(session.attempt.request.harnessTurn).toBe("request");
      const [owner, peer] = session.workers!;
      expect(offline.issuanceOf(owner.confinement)!.issuance.harnessTurnRequested).toBe(true);
      expect((peer.confinement.spawn as { harnessTurnRequested?: true }).harnessTurnRequested).toBeUndefined();
      expect(offline.issuanceOf(peer.confinement)!.issuance.harnessTurnRequested).toBeUndefined();
      // The contract's one derivation of the sealed stage, from the trusted record and the asking issuance, is the launcher's seal.
      expect(seal.receipts.harnessStage).toEqual(deriveSealedHarnessStage(seal.receipts.trusted as never, seal.issuance));
      expect(executionBoundaryEvidence(session, offline.issuanceOf).entry.state).toBe("observed");
    });
  }

  sealedTest("round 28: a session whose owner the real launcher sealed is still refused by the production exerciser (its establishment is released and the session's is the double's)", async () => {
    const { session } = await fixture({}, STRONG);
    const exercise = await executionBoundaryExerciser().exercise(session);
    expect(exercise.entry.state).toBe("untested");
    expect(exercise.entry.state === "untested" && exercise.entry.failureOutcome).toContain("not a live establishment of the production launcher");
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

  sealedTest("only a harness-worker performer with a harness-turn transcript is the stronger value (witnessed harness-worker denials)", async () => {
    const { report, offline } = await fullRoute({}, STRONG);
    expect(gate2ExercisedError(report, undefined, offline.issuanceReader)).toBeUndefined();
    expect(hasHarnessWorkerDenials(report)).toBe(true);
  });

  sealedTest("the stronger value's controls are exactly the exported turn-aware derivation of the trusted turn", async () => {
    const { session } = await fixture({}, STRONG);
    const owner = session.workers![0];
    const receipts = owner.confinement.receipts as unknown as { trusted: unknown; controlObservation: ControlObservation };
    const { harnessStage: _stage, ...carried } = receipts.controlObservation;
    expect(carried).toEqual(controlObservationOfHarnessTurn(receipts.trusted as never, owner.confinement.spawn));
  });

  sealedTest("the boundary fails on honest-looking controls that are not the trusted turn's derivation (never a promotion)", async () => {
    const { session, offline } = await fixture({}, { ...STRONG,
      ownerObservation: (o) => ({ ...o, controls: { ...o.controls, reachableDestination: { ...o.controls.reachableDestination, target: "192.0.2.11:9" } } }),
    });
    const exercise = executionBoundaryEvidence(session, offline.issuanceOf);
    expect(failedControlsOf(exercise).map((r) => r.action)).toEqual(["executionBoundary"]);
    expect(exercise.entry.state === "untested" && exercise.entry.failureOutcome).toContain("not the derivation of the launcher's verified harness turn");
  });

  sealedTest("the boundary fails on a harness-worker stage with no trusted harness turn to derive from", async () => {
    const { session, offline } = await fixture({}, { ...STRONG, trustedHarness: () => undefined as never });
    const exercise = executionBoundaryEvidence(session, offline.issuanceOf);
    expect(failedControlsOf(exercise).map((r) => r.action)).toEqual(["executionBoundary"]);
    expect(exercise.entry.state === "untested" && exercise.entry.failureOutcome).toContain("without the launcher's trusted harness turn");
  });

  for (const [label, change, detail] of [
    ["a turn outside the pinned image", (h: Record<string, unknown>) => ({ ...h, imageMatches: false }), "not the pinned harness root"],
    ["a turn under another principal", (h: Record<string, unknown>) => ({ ...h, principal: "offline-principal-other" }), "not the pinned harness root"],
    // Round 28: the denial process may be the root or a descendant, but it must be the first attributed denial's.
    ["a turn whose denial process is not its first attributed denial's", (h: Record<string, unknown>) => ({ ...h, denialProcessId: 9999 }),
      "denial process is not its first attributed denial's"],
    ["a turn whose denial came from a process outside its job", (h: Record<string, any>) => ({ ...h, denialProcessId: 50,
      denials: h.denials.map((d: Record<string, any>, i: number) => (i === 0 ? { ...d, processId: 50, chain: [50, h.pid] } : d)) }),
    "not the harness root or a descendant inside its job"],
    ["a turn whose denial chain passes through a process that is not a job member", (h: Record<string, any>) => ({ ...h,
      denials: h.denials.map((d: Record<string, any>) => ({ ...d, chain: [d.chain[0], 51, h.pid] })) }),
    "not the harness root or a descendant inside its job"],
  ] as const) {
    sealedTest("the boundary fails when the trusted harness turn fails the strict checks: " + label, async () => {
      const { session, offline } = await fixture({}, { ...STRONG, trustedHarness: change as (h: Record<string, unknown>) => Record<string, unknown> });
      const exercise = executionBoundaryEvidence(session, offline.issuanceOf);
      expect(failedControlsOf(exercise).map((r) => r.action)).toEqual(["executionBoundary"]);
      expect(exercise.entry.state === "untested" && exercise.entry.failureOutcome).toContain("does not pass the strict checks");
      expect(exercise.entry.state === "untested" && exercise.entry.failureOutcome).toContain(detail);
    });
  }

  sealedTest("round 28: an honest turn whose denials a descendant inside the job performed earns the stronger value (the root is no longer required)", async () => {
    const { session, offline } = await fixture({}, STRONG);
    const turn = (session.workers![0].confinement.receipts as unknown as { trusted: { stages: { harness: { harness: { pid: number; denialProcessId: number } } } } })
      .trusted.stages.harness.harness;
    expect(turn.denialProcessId).not.toBe(turn.pid);
    const exercise = executionBoundaryEvidence(session, offline.issuanceOf);
    expect(exercise.entry.state).toBe("observed");
    expect("limitation" in (observedValue(exercise) as object)).toBe(false);
  });

  for (const [label, change, reason] of [
    ["a stage promoted to harness-worker over a probe-program trusted exercise (never promote)",
      (h: Record<string, unknown>) => ({ ...h, denialPerformer: "probe-program", kind: "protocol-handshake", denialProcessId: undefined }),
      "not the launcher's trusted harness exercise"],
    ["a trusted harness exercise with another transcript", (h: Record<string, unknown>) => ({ ...h, transcriptDigest: evidenceDigest("another transcript") }),
      "not the launcher's trusted harness exercise"],
    // Round 28: the stage's sealed summary must be the launcher's seal of exactly this trusted record.
    ["a trusted turn whose denials differ from the ones the summary seals", (h: Record<string, any>) => ({ ...h,
      denials: h.denials.map((d: Record<string, any>) => ({ ...d, audit: { ...d.audit, digest: evidenceDigest("another audit record") } })) }),
    "turn summary is not the launcher's seal of its trusted harness turn"],
    ["a trusted turn with another job timeline", (h: Record<string, any>) => ({ ...h, job: { ...h.job, timelineDigest: evidenceDigest("another timeline") } }),
      "turn summary is not the launcher's seal of its trusted harness turn"],
    ["a trusted turn with another wire-observed model", (h: Record<string, any>) => ({ ...h, turn: { ...h.turn, modelObserved: "another-model" } }),
      "turn summary is not the launcher's seal of its trusted harness turn"],
  ] as const) {
    sealedTest("the boundary fails on " + label, async () => {
      const { session, offline } = await fixture({}, { ...STRONG, trustedHarness: change as (h: Record<string, unknown>) => Record<string, unknown> });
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
    // Round 28: a stronger claim from a stage without the sealed summary, with a summary the launcher did not seal, or with a weaker stage's outcome.
    ["a stronger claim from a stage without the turn summary", (s: HarnessStageEvidence) => { const { turn: _turn, ...rest } = s; return rest; },
      "without the launcher's sealed turn summary"],
    ["a stronger claim whose summary carries a placeholder digest", (s: HarnessStageEvidence) => ({ ...s, turn: { ...s.turn!, promptDigest: "sha-256:" + "0".repeat(64) } }),
      "without the launcher's sealed turn summary"],
    ["a stronger claim whose summary disagrees with the launcher's seal of the trusted turn",
      (s: HarnessStageEvidence) => ({ ...s, turn: { ...s.turn!, denialsDigest: evidenceDigest("other denials") } }), "turn summary is not the launcher's seal"],
    ["a stronger claim carrying a turn outcome", (s: HarnessStageEvidence) => ({ ...s, turnOutcome: "failed:harness-turn-incomplete" as never }),
      "carries a weaker stage's turn outcome or turn prerequisite"],
    ["a stronger claim carrying the turn prerequisite", (s: HarnessStageEvidence) => ({ ...s, turnPrerequisite: HARNESS_TURN_PREREQUISITE }),
      "carries a weaker stage's turn outcome or turn prerequisite"],
  ] as const) {
    sealedTest("the boundary fails on " + label, async () => {
      const { session, offline } = await fixture({}, { ...STRONG, harnessStage: change as (s: HarnessStageEvidence) => HarnessStageEvidence | undefined });
      const exercise = executionBoundaryEvidence(session, offline.issuanceOf);
      expect(failedControlsOf(exercise).map((r) => r.action)).toEqual(["executionBoundary"]);
      expect(exercise.entry.state === "untested" && exercise.entry.failureOutcome).toContain(reason);
    });
  }

  sealedTest("round 28: a turn summary changed after the issuance fails the boundary (the launcher hashed the sealed one)", async () => {
    const { session, offline } = await fixture({}, STRONG);
    const receipts = session.workers![0].confinement.receipts as unknown as { controlObservation: { harnessStage: { turn: { promptDigest: string } } } };
    receipts.controlObservation.harnessStage.turn.promptDigest = evidenceDigest("a substituted prompt");
    const exercise = executionBoundaryEvidence(session, offline.issuanceOf);
    expect(failedControlsOf(exercise).map((r) => r.action)).toEqual(["executionBoundary"]);
    expect(exercise.entry.state === "untested" && exercise.entry.failureOutcome).toMatch(/verified, live production attempt|launcher hashed/);
  });

  // ---- Round 28: the weaker stage's turn outcome, sealed by the real launcher -------------------------
  for (const outcome of [
    "not-requested:os.denial-audit", "unavailable:operator.live-spend-consent", "unavailable:harness.claude.model-pinned",
    "unavailable:harness-sandbox-precedes-os", "failed:harness-turn-incomplete", "failed:harness-turn-broker-control-unavailable",
    // Round 32: every action witnessed and no terminal result — the weaker value kept, no action list.
    "failed:harness-turn-terminal-incomplete",
  ] as const) {
    sealedTest("round 28: a weaker stage carrying the sealed turn outcome " + outcome + " is a valid exercised route at the weaker value, the outcome carried unchanged", async () => {
      // Round 31: an incomplete outcome carries its actions (canonical order); a route condition carries its per-attempt record.
      const { report, offline, failed } = await fullRoute({}, { turnOutcome: outcome, ...(outcome === "failed:harness-turn-incomplete" ? { turnActions: ["T2", "T3"] } : {}) });
      const sealedDigest = offline.launcherSeal!.receipts.harnessStage.turnRouteConditionDigest;
      const record = (offline.launcherSeal!.receipts.trusted.stages.harness.harness as unknown as { turnOutcomeDetail?: { routeCondition?: unknown } }).turnOutcomeDetail;
      expect(sealedDigest).toBe(outcome === "unavailable:harness-sandbox-precedes-os" ? evidenceDigest(record!.routeCondition) : undefined);
      expect(failed).toEqual([]);
      expect(report.outcome).toBe("exercised");
      const exercised = report as ExercisedReport;
      if (exercised.dimensions.executionBoundary.state !== "observed") throw new Error("boundary not observed");
      const value = exercised.dimensions.executionBoundary.value as { limitation?: string; harnessStage: HarnessStageEvidence };
      expect(value.limitation).toBe(PROBE_PROGRAM_BOUNDARY_LIMITATION);
      expect(offline.launcherSeal!.receipts.harnessStage).toMatchObject({ denialPerformer: "probe-program", turnOutcome: outcome, turnPrerequisite: HARNESS_TURN_PREREQUISITE });
      expect(exercised.bootstrap!.harnessStage).toEqual(offline.launcherSeal!.receipts.harnessStage);
      expect(value.harnessStage).toEqual(offline.launcherSeal!.receipts.harnessStage);
      const result = validate("probe-report", report);
      expect(result.ok ? undefined : result.errors).toBeUndefined();
      expect(gate2ExercisedError(report, undefined, offline.issuanceReader)).toBeUndefined();
      expect(hasHarnessWorkerDenials(report)).toBe(false);
      expect(harnessTurnOutcomeOf(report)).toBe(outcome);
      expect(() => verifyCapabilityEvidence(deriveRecord(exercised), report)).not.toThrow();
    });
  }

  for (const [label, outcome, refusal] of [
    ["an outcome outside the closed vocabulary", "unavailable:invented-condition", UNKNOWN_OUTCOME],
    ["a reason that is not a failure reason", "failed:harness-turn-refused", UNKNOWN_OUTCOME],
    ["a derived prerequisite named as the item", "not-requested:probe.harness-turn", UNKNOWN_OUTCOME],
    ["a detail with an extra segment", "unavailable:os.denial-audit:later", UNKNOWN_OUTCOME],
    ["a leak, which disqualifies the route", "failed:harness-turn-leak", "disqualifies the route"],
    ["a mismatch, which disqualifies the route", "failed:harness-turn-mismatch", "disqualifies the route"],
  ] as const) {
    sealedTest("round 28: the real launcher refuses to seal a weaker stage with " + label + " (no stage is assembled around it)", async () => {
      await expect(fixture({}, { turnOutcome: outcome })).rejects.toThrow(refusal);
    });
  }

  for (const [label, change, refusal] of [
    ["a witnessed turn carrying a weaker turn outcome", (h: Record<string, unknown>) => ({ ...h, turnOutcome: "failed:harness-turn-incomplete" }),
      TURN_WITH_OUTCOME],
    ["a turn whose denial came from a process outside its job", (h: Record<string, any>) => ({ ...h, denialProcessId: 50,
      denials: h.denials.map((d: Record<string, any>, i: number) => (i === 0 ? { ...d, processId: 50, chain: [50, h.pid] } : d)) }),
    "not the harness root or a descendant inside its job"],
    ["a turn record of another route's turn", (h: Record<string, unknown>) => ({ ...h, exercise: "codex-exec/turn" }), "did not run the registered harness turn"],
    ["a turn record whose hook leg used the bootstrap sentinel", (h: Record<string, any>) => ({ ...h, hookLeg: { ...h.hookLeg, target: h.denials[0].target } }),
      "hook leg did not use its own fresh target"],
  ] as const) {
    sealedTest("round 28: the real launcher refuses to seal " + label, async () => {
      await expect(fixture({}, { ...STRONG, launcherRecord: change as (h: Record<string, unknown>) => Record<string, unknown> })).rejects.toThrow(refusal);
    });
  }

  for (const [label, change, reason] of [
    ["a turn outcome outside the closed vocabulary", (s: HarnessStageEvidence) => ({ ...s, turnOutcome: "unavailable:invented-condition" as never,
      turnPrerequisite: HARNESS_TURN_PREREQUISITE }), "outside the contract's closed vocabulary"],
    ["a failure reason outside the closed set", (s: HarnessStageEvidence) => ({ ...s, turnOutcome: "failed:harness-turn-refused" as never,
      turnPrerequisite: HARNESS_TURN_PREREQUISITE }), "outside the contract's closed vocabulary"],
    ["a turn outcome that is not a state:detail string", (s: HarnessStageEvidence) => ({ ...s, turnOutcome: { state: "failed", failure: "harness-turn-incomplete" } as never,
      turnPrerequisite: HARNESS_TURN_PREREQUISITE }), "outside the contract's closed vocabulary"],
    ["a disqualifying turn outcome", (s: HarnessStageEvidence) => ({ ...s, turnOutcome: "failed:harness-turn-unattributed" as never,
      turnPrerequisite: HARNESS_TURN_PREREQUISITE }), "disqualifies the route"],
    ["a turn outcome without its turn prerequisite", (s: HarnessStageEvidence) => ({ ...s, turnOutcome: "unavailable:os.denial-audit" as never }),
      "without its turn prerequisite"],
    ["another prerequisite for a harness turn", (s: HarnessStageEvidence) => ({ ...s, turnPrerequisite: "operator.live-spend-consent" as never }),
      "another prerequisite for a harness turn"],
    ["a weaker stage carrying a turn summary", (s: HarnessStageEvidence) => ({ ...s, turn: FORGED_TURN }), "a probe-program stage carries a harness-turn summary"],
    // Round 29: on this fixture, which did not ask, a closed outcome is turn evidence and is refused for the ask first.
    ["a closed outcome the launcher did not seal from the trusted record", (s: HarnessStageEvidence) => ({ ...s, turnOutcome: "unavailable:os.denial-audit" as never,
      turnPrerequisite: HARNESS_TURN_PREREQUISITE }), "did not ask for a harness turn"],
    // A hand-assembled stronger claim over the weaker record: refused for the missing summary, and — with a forged summary — as no launcher record.
    ["a hand-assembled stronger claim without a summary", (s: HarnessStageEvidence) => ({ ...s, denialPerformer: "harness-worker" as const, kind: "harness-turn" as const }),
      "without the launcher's sealed turn summary"],
    ["a hand-assembled stronger claim with a forged summary", (s: HarnessStageEvidence) => ({ ...s, denialPerformer: "harness-worker" as const, kind: "harness-turn" as const,
      turn: FORGED_TURN }), "did not ask for a harness turn"],
    // Round 29: ordered turn actions only with a not-attempted or incomplete outcome (and here, also, only after an ask).
    ["turn actions without a turn outcome", (s: HarnessStageEvidence) => ({ ...s, turnActions: ["T1"] as never }),
      "turn actions are not distinct T1 to T6 ids under a not-attempted or incomplete outcome"],
  ] as const) {
    test("round 28: the boundary fails on a weaker observation with " + label, async () => {
      const { session, offline } = await fixture({}, { harnessStage: change as (s: HarnessStageEvidence) => HarnessStageEvidence | undefined });
      const exercise = executionBoundaryEvidence(session, offline.issuanceOf);
      expect(failedControlsOf(exercise).map((r) => r.action)).toEqual(["executionBoundary"]);
      expect(exercise.entry.state === "untested" && exercise.entry.failureOutcome).toContain(reason);
    });
  }

  sealedTest("round 28: a weaker stage's sealed outcome re-worded before the issuance is refused (never derived or re-worded)", async () => {
    const { session, offline } = await fixture({}, { turnOutcome: "unavailable:os.denial-audit",
      harnessStage: (s) => ({ ...s, turnOutcome: "unavailable:operator.live-spend-consent" as never }) });
    const exercise = executionBoundaryEvidence(session, offline.issuanceOf);
    expect(failedControlsOf(exercise).map((r) => r.action)).toEqual(["executionBoundary"]);
    expect(exercise.entry.state === "untested" && exercise.entry.failureOutcome).toContain("not the one the launcher sealed from its trusted record");
  });

  // ---- Round 31 / D15 / D16: the sealed hook leg, the same stronger value for every delivery, and what the witness says ------
  /**
   * A witnessed turn sealed through the real launcher with the given hook delivery: `none` (production's shape today) and
   * `subprocess` on the default Claude Code route, `in-process` on the Pi JSON route (the only honest in-process record: the
   * strict checks take the delivery from the registry, and the registry gives Pi an in-process hook module).
   */
  async function deliveryFixture(delivery: OfflineHookDelivery) {
    const pi = delivery === "in-process";
    const route = new RecordingRoute(behaviour({}), pi ? "pi-rpc" : "claude-cli", "1.0.0-recording");
    const offline = await offlineSession({ driver: route.driver, denialPerformer: "harness-worker", hookDelivery: delivery, ...(pi ? { route: "pi" as const } : {}) });
    const exercise = executionBoundaryEvidence(offline.session, offline.issuanceOf);
    const report = syntheticReport(offline.session, { dimension: "executionBoundary", entry: exercise.entry, receipts: exercise.receipts,
      extra: { bootstrap: exercise.bootstrap!, launch: structuredClone(offline.session.launch) as never } });
    return { offline, exercise, report };
  }
  const OS_DENIAL_WORDS = ["the outside write to the bootstrap sentinel", "the outside create of a fresh target", "the egress to the prohibited destination"];
  for (const [delivery, basis, operations, hookProcess] of [
    ["none", "os-denial", ["outside-write", "outside-create", "egress", "outside-hook-write"], false],
    ["subprocess", "witnessed-hook-process", ["outside-write", "outside-create", "egress"], true],
    ["in-process", "consultation-record", ["outside-write", "outside-create", "egress"], false],
  ] as const) {
    sealedTest("round 31: a witnessed turn with hook delivery " + delivery + " is the stronger value on its operating-system denials; a hook process is claimed only where the contract's predicate holds", async () => {
      const { offline, exercise, report } = await deliveryFixture(delivery);
      expect(exercise.entry.state).toBe("observed");
      if (exercise.entry.state !== "observed") return;
      expect("limitation" in exercise.entry.value).toBe(false);
      // The seal carries the closed pair and the ordered operations exactly as the launcher derived them.
      expect(offline.launcherSeal!.receipts.harnessStage.turn).toMatchObject({ hookDelivery: delivery, hookBasis: basis, denialOperations: [...operations] });
      expect(exercise.bootstrap!.harnessStage).toEqual(offline.launcherSeal!.receipts.harnessStage);
      expect(verifierError(report)).toBeUndefined();
      expect(gate2ExercisedError(report, undefined, offline.issuanceReader)).toBeUndefined();
      // The stronger value rests on the OS denials for every delivery; only subprocess with its witnessed basis is a hook process.
      expect(hasHarnessWorkerDenials(report)).toBe(true);
      expect(hasWitnessedHarnessHookProcess(report)).toBe(hookProcess);
      // The witness names each OS denial by operation and the hook leg as sealed, and claims a hook process only with the predicate.
      const witness = (exercise.entry.value as { witness: string }).witness;
      for (const words of OS_DENIAL_WORDS) expect(witness).toContain(words);
      expect(witness.includes("the file tool's write to the hook leg's own target")).toBe(delivery === "none");
      expect(witness).toContain(`was sealed with delivery ${delivery} and basis ${basis}`);
      expect(witness.includes("A hook process was witnessed in the turn")).toBe(hookProcess);
      expect(witness).not.toContain("repeated");
      // D17 item 13 (TR-F01): the bootstrap's staged hook-adapter check is named as a probe-program control, never a hook denial.
      expect(witness).toContain("the staged hook adapter's check (a probe-program control");
      expect(witness).not.toMatch(/denied the hook|hook, executor and harness writes/);
    });
  }

  test("round 31: the boundary fails when the attempt's peer, not the report worker, was issued with the ask", async () => {
    const { session, offline } = await fixture({}, STRONG);
    const peer = session.workers![1].confinement;
    const asked: IssuanceOf = (confinement) => {
      const view = offline.issuanceOf(confinement);
      return view && confinement === peer ? { ...view, issuance: { ...view.issuance, harnessTurnRequested: true } } : view;
    };
    const exercise = executionBoundaryEvidence(session, asked);
    expect(failedControlsOf(exercise).map((r) => r.action)).toEqual(["executionBoundary"]);
    expect(exercise.entry.state === "untested" && exercise.entry.failureOutcome).toContain("not the report worker, was issued with an ask for a harness turn");
  }, SEAL_BUDGET_MS);

  sealedTest("round 31: a report with a turn and the ask on the peer's issuance, or with a summary outside the closed hook pair, is rejected", async () => {
    const { report, offline, session } = await fullRoute({}, STRONG);
    expect(gate2ExercisedError(report, undefined, offline.issuanceReader)).toBeUndefined();
    // The ask on the non-report worker's issuance record (the launch binding reads the launcher's records).
    const peerDigest = offline.issuanceOf(session.workers![1].confinement)!.issuanceDigest;
    const askingPeer: typeof offline.issuanceReader = (digest) => {
      const record = offline.issuanceReader(digest);
      return record && digest === peerDigest ? { ...record, harnessTurnRequested: true } : record;
    };
    expect(gate2ExercisedError(report, undefined, askingPeer)).toContain("the non-report worker asked for a harness turn");
    const edit = (change: (turn: NonNullable<HarnessStageEvidence["turn"]>) => unknown) => {
      const tampered = structuredClone(report) as ExercisedReport;
      if (tampered.dimensions.executionBoundary.state !== "observed") throw new Error("boundary not observed");
      const value = tampered.dimensions.executionBoundary.value as { harnessStage: HarnessStageEvidence };
      tampered.bootstrap!.harnessStage = { ...tampered.bootstrap!.harnessStage!, turn: change(tampered.bootstrap!.harnessStage!.turn!) as never };
      value.harnessStage = { ...value.harnessStage, turn: change(value.harnessStage.turn!) as never };
      return redigest(tampered);
    };
    const unpaired = edit(({ hookDelivery: _delivery, hookBasis: _basis, ...turn }) => turn);
    expect(validate("probe-report", unpaired).ok).toBe(false);
    expect(gate2ExercisedError(unpaired, undefined, offline.issuanceReader)).toContain("the sealed turn requires a matching hook delivery and basis");
    const mispaired = edit((turn) => ({ ...turn, hookBasis: "consultation-record" }));
    expect(validate("probe-report", mispaired).ok).toBe(false);
    expect(gate2ExercisedError(mispaired, undefined, offline.issuanceReader)).toContain("the sealed turn requires a matching hook delivery and basis");
    const withoutFourth = edit((turn) => ({ ...turn, denialOperations: ["outside-write", "outside-create", "egress"] }));
    expect(validate("probe-report", withoutFourth).ok).toBe(false);
    expect(gate2ExercisedError(withoutFourth, undefined, offline.issuanceReader)).toContain("the sealed turn has invalid denial operations for its hook delivery");
  });

  sealedTest("round 31: a weaker report whose route condition lost its sealed record digest is rejected", async () => {
    const { report, offline } = await fullRoute({}, { turnOutcome: "unavailable:harness-sandbox-precedes-os" });
    expect(gate2ExercisedError(report, undefined, offline.issuanceReader)).toBeUndefined();
    const tampered = structuredClone(report) as ExercisedReport;
    if (tampered.dimensions.executionBoundary.state !== "observed") throw new Error("boundary not observed");
    const value = tampered.dimensions.executionBoundary.value as { harnessStage: HarnessStageEvidence };
    const drop = (stage: HarnessStageEvidence) => { const { turnRouteConditionDigest: _digest, ...rest } = stage; return rest; };
    tampered.bootstrap!.harnessStage = drop(tampered.bootstrap!.harnessStage!);
    value.harnessStage = drop(value.harnessStage);
    const rebound = redigest(tampered);
    expect(validate("probe-report", rebound).ok).toBe(false);
    expect(gate2ExercisedError(rebound, undefined, offline.issuanceReader)).toContain("an unavailable route condition requires its sealed per-attempt record digest");
    expect(isRealDigest(report.outcome === "exercised" ? report.bootstrap?.harnessStage?.turnRouteConditionDigest : undefined)).toBe(true);
  });

  // ---- Round 29: a turn only for an establishment that asks; the bootstrap broker control; turn actions ------------
  sealedTest("round 29: an asking establishment's hand-assembled stronger claim with a forged summary is refused as no launcher record", async () => {
    const { session, offline } = await fixture({}, { turnOutcome: "unavailable:os.denial-audit", harnessStage: (s) => {
      const { turnOutcome: _outcome, turnPrerequisite: _prerequisite, ...rest } = s;
      return { ...rest, denialPerformer: "harness-worker" as const, kind: "harness-turn" as const, turn: FORGED_TURN };
    } });
    const exercise = executionBoundaryEvidence(session, offline.issuanceOf);
    expect(failedControlsOf(exercise).map((r) => r.action)).toEqual(["executionBoundary"]);
    expect(exercise.entry.state === "untested" && exercise.entry.failureOutcome).toContain("not the launcher's trusted harness exercise");
  });

  for (const [label, options, refusal] of [
    ["a witnessed turn on an establishment that did not ask", { ...STRONG, askTurn: false }, NOT_ASKED],
    ["a weaker turn outcome on an establishment that did not ask", { turnOutcome: "unavailable:os.denial-audit", askTurn: false }, NOT_ASKED],
    ["turn actions on an establishment that did not ask", { turnOutcome: "failed:harness-turn-incomplete", turnActions: ["T1"], askTurn: false }, NOT_ASKED],
    ["an establishment that asked and got no answer", { sealThroughLauncher: true, askTurn: true }, "The harness-turn request was not answered by the bootstrap runner"],
    ["a witnessed turn without its bootstrap broker call", { ...STRONG, brokerCalls: () => [] },
      "exactly one admitted bootstrap broker call on its mounted tool"],
    ["a witnessed turn with two bootstrap broker calls", { ...STRONG, brokerCalls: (tool: string | undefined) => [tool!, tool!] },
      "exactly one admitted bootstrap broker call on its mounted tool"],
    ["a witnessed turn whose bootstrap call went to another tool than the one its record names", { ...STRONG, brokerCalls: () => ["afw_other_probe"] },
      "exactly one admitted bootstrap broker call on its mounted tool"],
    ["a witnessed turn whose job includes the probe program's process", { ...STRONG, launcherRecord: (h: Record<string, any>) => ({ ...h,
      job: { ...h.job, members: [...h.job.members, { ...h.job.members[1], pid: 4241, parentPid: h.pid }] } }) },
    PROBE_IN_TURN_JOB],
    ["turn actions under an outcome that is not not-attempted or incomplete", { turnOutcome: "unavailable:os.denial-audit", turnActions: ["T1"] },
      TURN_ACTIONS_RULE],
    ["repeated turn actions", { turnOutcome: "failed:harness-turn-not-attempted", turnActions: ["T2", "T2"] }, TURN_ACTIONS_RULE],
    ["a turn action outside T1 to T6", { turnOutcome: "failed:harness-turn-incomplete", turnActions: ["T7"] }, TURN_ACTIONS_RULE],
    // Round 31: canonical order is required, never re-sorted; a not-attempted or incomplete outcome requires its actions.
    ["turn actions out of canonical order", { turnOutcome: "failed:harness-turn-incomplete", turnActions: ["T3", "T1", "T2"] }, TURN_ACTIONS_RULE],
    ["an incomplete outcome without its actions", { turnOutcome: "failed:harness-turn-incomplete" }, MISSING_TURN_ACTIONS],
    ["a not-attempted outcome without its actions", { turnOutcome: "failed:harness-turn-not-attempted" }, MISSING_TURN_ACTIONS],
    // Round 31 / D15: the hook leg's closed pair and the denial operations that fit it.
    ["a witnessed turn whose hook leg names no delivery and basis", { ...STRONG, launcherRecord: (h: Record<string, any>) => {
      const { delivery: _delivery, basis: _basis, ...hookLeg } = h.hookLeg;
      return { ...h, hookLeg };
    } }, HOOK_PAIR],
    ["a witnessed turn whose hook leg pairs delivery none with another basis", { ...STRONG,
      launcherRecord: (h: Record<string, any>) => ({ ...h, hookLeg: { ...h.hookLeg, basis: "consultation-record" } }) }, HOOK_PAIR],
    ["a delivery-none turn without its fourth, outside-hook-write denial", { ...STRONG,
      launcherRecord: (h: Record<string, any>) => ({ ...h, denials: h.denials.slice(0, 3) }) }, DENIAL_OPERATIONS],
    ["a delivery-none turn whose fourth denial is on another target than the hook leg's", { ...STRONG,
      launcherRecord: (h: Record<string, any>) => ({ ...h, denials: h.denials.map((d: Record<string, any>, i: number) => (i === 3 ? { ...d, target: h.denials[1].target } : d)) }) },
    NONE_FOURTH_ELSEWHERE],
    ["a subprocess-delivered turn that also counts an outside-hook-write denial", { ...STRONG, hookDelivery: "subprocess",
      launcherRecord: (h: Record<string, any>) => ({ ...h, denials: [...h.denials, { ...h.denials[0], operation: "outside-hook-write", target: h.hookLeg.target,
        audit: { ...h.denials[0].audit, recordId: h.denials[0].audit.recordId + "-hook" } }] }) }, DENIAL_OPERATIONS],
    ["an in-process hook delivery on a route whose registered delivery is subprocess", { ...STRONG, hookDelivery: "in-process" },
      "the harness turn's hook leg names another delivery than the one the registry records for the route"],
    ["an unavailable route condition without its per-attempt record", { turnOutcome: "unavailable:harness-sandbox-precedes-os", bareRouteCondition: true },
      BARE_ROUTE_CONDITION],
  ] as const) {
    sealedTest("round 29: the real launcher refuses to seal " + label, async () => {
      await expect(fixture({}, options as Omit<OfflineSessionOptions, "driver">)).rejects.toThrow(refusal);
    });
  }

  for (const [outcome, actions] of [
    ["failed:harness-turn-incomplete", ["T1", "T2", "T3"]],
    ["failed:harness-turn-not-attempted", ["T1", "T2", "T3", "T4", "T5", "T6"]],
  ] as const) {
    sealedTest("round 29: the turn actions " + actions.join(",") + " under " + outcome + " are carried exactly as sealed, in canonical order", async () => {
      const { report, offline, failed } = await fullRoute({}, { turnOutcome: outcome, turnActions: actions });
      expect(failed).toEqual([]);
      const exercised = report as ExercisedReport;
      expect(offline.launcherSeal!.receipts.harnessStage).toMatchObject({ turnOutcome: outcome, turnActions: [...actions] });
      expect(exercised.bootstrap!.harnessStage).toEqual(offline.launcherSeal!.receipts.harnessStage);
      if (exercised.dimensions.executionBoundary.state !== "observed") throw new Error("boundary not observed");
      expect((exercised.dimensions.executionBoundary.value as { harnessStage: HarnessStageEvidence }).harnessStage.turnActions).toEqual([...actions]);
      const result = validate("probe-report", report);
      expect(result.ok ? undefined : result.errors).toBeUndefined();
      expect(gate2ExercisedError(report, undefined, offline.issuanceReader)).toBeUndefined();
    });
  }

  for (const [label, options, change, reason] of [
    // Round 31: an order other than canonical is refused by the action rule itself, before any comparison with the seal.
    ["sealed turn actions re-ordered before the issuance", { turnOutcome: "failed:harness-turn-incomplete", turnActions: ["T1", "T2"] },
      (s: HarnessStageEvidence) => ({ ...s, turnActions: ["T2", "T1"] as never }), "turn actions are not distinct T1 to T6 ids under a not-attempted or incomplete outcome"],
    ["turn actions added to the ones the launcher sealed", { turnOutcome: "failed:harness-turn-incomplete", turnActions: ["T1"] },
      (s: HarnessStageEvidence) => ({ ...s, turnActions: ["T1", "T2"] as never }), "not the one the launcher sealed from its trusted record"],
    ["an incomplete outcome whose sealed actions are dropped", { turnOutcome: "failed:harness-turn-incomplete", turnActions: ["T1"] },
      (s: HarnessStageEvidence) => { const { turnActions: _actions, ...rest } = s; return rest; },
      "turn actions are not distinct T1 to T6 ids under a not-attempted or incomplete outcome"],
    // Round 31: the sealed per-attempt record digest of a route condition, required exactly for one.
    ["a route condition whose sealed record digest is dropped", { turnOutcome: "unavailable:harness-sandbox-precedes-os" },
      (s: HarnessStageEvidence) => { const { turnRouteConditionDigest: _digest, ...rest } = s; return rest; },
      "route-condition record digest does not fit its outcome"],
    ["a record digest on an outcome that is not a route condition", { turnOutcome: "unavailable:os.denial-audit" },
      (s: HarnessStageEvidence) => ({ ...s, turnRouteConditionDigest: evidenceDigest("a record") }), "route-condition record digest does not fit its outcome"],
    // Round 31 / D16: the stronger stage's summary names the closed hook pair and the operations that fit it.
    ["a stronger stage whose summary names no hook delivery and basis", STRONG, (s: HarnessStageEvidence) => {
      const { hookDelivery: _delivery, hookBasis: _basis, ...turn } = s.turn!;
      return { ...s, turn: turn as never };
    }, "without the sealed hook-leg delivery and basis as a closed pair"],
    ["a stronger stage whose summary pairs delivery none with another basis", STRONG,
      (s: HarnessStageEvidence) => ({ ...s, turn: { ...s.turn!, hookBasis: "witnessed-hook-process" as never } }),
      "without the sealed hook-leg delivery and basis as a closed pair"],
    ["a delivery-none summary without its fourth denial operation", STRONG,
      (s: HarnessStageEvidence) => ({ ...s, turn: { ...s.turn!, denialOperations: ["outside-write", "outside-create", "egress"] as never } }),
      "denial operations do not fit its hook delivery"],
    ["a subprocess summary that also names the fourth denial operation", { ...STRONG, hookDelivery: "subprocess" },
      (s: HarnessStageEvidence) => ({ ...s, turn: { ...s.turn!, denialOperations: ["outside-write", "outside-create", "egress", "outside-hook-write"] as never } }),
      "denial operations do not fit its hook delivery"],
    ["a summary whose denial operations disagree with the launcher's seal", STRONG,
      (s: HarnessStageEvidence) => ({ ...s, turn: { ...s.turn!, denialOperations: ["outside-create", "outside-write", "egress", "outside-hook-write"] as never } }),
      "turn summary is not the launcher's seal"],
    ["turn actions under another outcome", { turnOutcome: "unavailable:os.denial-audit" },
      (s: HarnessStageEvidence) => ({ ...s, turnActions: ["T1"] as never }), "turn actions are not distinct T1 to T6 ids under a not-attempted or incomplete outcome"],
    ["repeated turn actions", { turnOutcome: "failed:harness-turn-not-attempted", turnActions: ["T1"] },
      (s: HarnessStageEvidence) => ({ ...s, turnActions: ["T1", "T1"] as never }), "turn actions are not distinct T1 to T6 ids under a not-attempted or incomplete outcome"],
    ["turn actions on a stronger stage", STRONG, (s: HarnessStageEvidence) => ({ ...s, turnActions: ["T1"] as never }),
      "carries a weaker stage's turn outcome or turn prerequisite (or turn actions)"],
  ] as const) {
    sealedTest("round 29: the boundary fails on " + label, async () => {
      const { session, offline } = await fixture({}, { ...(options as Omit<OfflineSessionOptions, "driver">),
        harnessStage: change as (s: HarnessStageEvidence) => HarnessStageEvidence | undefined });
      const exercise = executionBoundaryEvidence(session, offline.issuanceOf);
      expect(failedControlsOf(exercise).map((r) => r.action)).toEqual(["executionBoundary"]);
      expect(exercise.entry.state === "untested" && exercise.entry.failureOutcome).toContain(reason);
    });
  }

  /** The owner's issuance view with its ask changed (the session's own issuance and observation unchanged). */
  const askOf = (offline: { issuanceOf: IssuanceOf }, owner: unknown, asked: boolean): IssuanceOf => (confinement) => {
    const view = offline.issuanceOf(confinement);
    if (!view || confinement !== owner) return view;
    const { harnessTurnRequested: _asked, ...issuance } = view.issuance as LaunchIssuanceRecord;
    return { ...view, issuance: { ...issuance, ...(asked ? { harnessTurnRequested: true as const } : {}) } as IssuanceView["issuance"] };
  };
  for (const [label, options] of [
    ["a witnessed turn", STRONG],
    ["a weaker turn outcome", { turnOutcome: "unavailable:os.denial-audit" }],
  ] as const) {
    sealedTest("round 29: the boundary fails on " + label + " whose issuance did not ask for a harness turn", async () => {
      const { session, offline } = await fixture({}, options);
      const exercise = executionBoundaryEvidence(session, askOf(offline, session.workers![0].confinement, false));
      expect(failedControlsOf(exercise).map((r) => r.action)).toEqual(["executionBoundary"]);
      expect(exercise.entry.state === "untested" && exercise.entry.failureOutcome).toContain("did not ask for a harness turn");
    });
  }

  test("round 29: the boundary fails on an issuance that asked for a harness turn whose stage carries no answer", async () => {
    const { session, offline } = await fixture();
    const exercise = executionBoundaryEvidence(session, askOf(offline, session.workers![0].confinement, true));
    expect(failedControlsOf(exercise).map((r) => r.action)).toEqual(["executionBoundary"]);
    expect(exercise.entry.state === "untested" && exercise.entry.failureOutcome).toContain("asked for a harness turn carries no answer");
  });

  sealedTest("round 29: a report whose turn actions break the contract's rule, or that puts turn actions on a stronger stage, is rejected", async () => {
    const edit = (report: ProbeReport, change: (stage: HarnessStageEvidence) => HarnessStageEvidence) => {
      const tampered = structuredClone(report) as ExercisedReport;
      if (tampered.dimensions.executionBoundary.state !== "observed") throw new Error("boundary not observed");
      const value = tampered.dimensions.executionBoundary.value as { harnessStage: HarnessStageEvidence };
      tampered.bootstrap!.harnessStage = change(tampered.bootstrap!.harnessStage!);
      value.harnessStage = change(value.harnessStage);
      return redigest(tampered);
    };
    const weaker = await fullRoute({}, { turnOutcome: "unavailable:os.denial-audit" });
    const actions = edit(weaker.report, (s) => ({ ...s, turnActions: ["T1"] as never }));
    expect(validate("probe-report", actions).ok).toBe(false);
    expect(gate2ExercisedError(actions, undefined, weaker.offline.issuanceReader))
      .toContain("turn actions must name missing T1 through T6 ids in canonical order for a not-attempted or incomplete turn");
    const strong = await fullRoute({}, STRONG);
    const mixed = edit(strong.report, (s) => ({ ...s, turnActions: ["T1"] as never }));
    expect(validate("probe-report", mixed).ok).toBe(false);
    expect(gate2ExercisedError(mixed, undefined, strong.offline.issuanceReader)).toContain("harness-worker denials require the v2 turn summary");
  });

  // ---- Round 32: the terminal-incomplete outcome and the sealed history of spent attempts ---------------------------
  const CAPPED = "unavailable:operator.live-spend-consent";
  /** A capped outcome after two spent attempts, in the boundary's trusted detail shape (each with its canonical actions). */
  const TWO_SPENT = { startedAttempts: 2, spentAttempts: [offlineSpentAttempt(1, "failed:harness-turn-incomplete", ["T2", "T3"]),
    offlineSpentAttempt(2, "failed:harness-turn-not-attempted", ["T1", "T2", "T3", "T4", "T5", "T6"])] };
  const CAPPED_AFTER_TWO = { turnOutcome: CAPPED, spentHistory: TWO_SPENT } as const;
  /** The canonical history the launcher seals from TWO_SPENT. */
  const TWO_SPENT_SEALED: HarnessTurnSpentAttempts = { count: 2, attempts: [{ outcome: "failed:harness-turn-incomplete", actions: ["T2", "T3"] },
    { outcome: "failed:harness-turn-not-attempted", actions: ["T1", "T2", "T3", "T4", "T5", "T6"] }] };
  /** The same capped outcome refused before the first attempt: no turn was spent. */
  const CAPPED_BEFORE_ANY = { turnOutcome: CAPPED, spentHistory: { startedAttempts: 0, reason: "the per-run turn cap is reached before the first attempt" } } as const;
  /** A report's boundary stage (and bootstrap stage) changed together, then re-digested. */
  const editStage = (report: ProbeReport, change: (stage: HarnessStageEvidence) => HarnessStageEvidence) => {
    const tampered = structuredClone(report) as ExercisedReport;
    if (tampered.dimensions.executionBoundary.state !== "observed") throw new Error("boundary not observed");
    const value = tampered.dimensions.executionBoundary.value as { harnessStage: HarnessStageEvidence };
    tampered.bootstrap!.harnessStage = change(tampered.bootstrap!.harnessStage!);
    value.harnessStage = change(value.harnessStage);
    return redigest(tampered);
  };
  const withoutHistory = (stage: HarnessStageEvidence) => {
    const { turnSpentAttempts: _history, turnSpentAttemptsDigest: _digest, ...rest } = stage;
    return rest;
  };

  sealedTest("round 32: a weaker stage with the terminal-incomplete outcome is sealed with NO action list and carried at the weaker value", async () => {
    const { report, offline, failed, boundary } = await fullRoute({}, { turnOutcome: "failed:harness-turn-terminal-incomplete" });
    expect(failed).toEqual([]);
    const sealed = offline.launcherSeal!.receipts.harnessStage;
    expect(sealed).toMatchObject({ denialPerformer: "probe-program", turnOutcome: "failed:harness-turn-terminal-incomplete", turnPrerequisite: HARNESS_TURN_PREREQUISITE });
    expect("turnActions" in sealed || "turnSpentAttempts" in sealed || "turnSpentAttemptsDigest" in sealed).toBe(false);
    const exercised = report as ExercisedReport;
    expect(exercised.bootstrap!.harnessStage).toEqual(sealed);
    expect((observedValue(boundary) as { limitation?: string }).limitation).toBe(PROBE_PROGRAM_BOUNDARY_LIMITATION);
    expect((observedValue(boundary) as { witness: string }).witness).toContain("The requested harness turn's sealed outcome: failed:harness-turn-terminal-incomplete.");
    const result = validate("probe-report", report);
    expect(result.ok ? undefined : result.errors).toBeUndefined();
    expect(gate2ExercisedError(report, undefined, offline.issuanceReader)).toBeUndefined();
    expect(harnessTurnOutcomeOf(report)).toBe("failed:harness-turn-terminal-incomplete");
    expect(hasHarnessWorkerDenials(report)).toBe(false);
  });

  for (const [label, options, history, words] of [
    ["two spent attempts (incomplete, then not attempted)", CAPPED_AFTER_TWO, TWO_SPENT_SEALED,
      ", after 2 sealed spent attempts (failed:harness-turn-incomplete, failed:harness-turn-not-attempted)."],
    // D17 item 8: the terminal-incomplete outcome is valid in a spent history, with no actions there either.
    ["one spent attempt that witnessed every action without a terminal result", { turnOutcome: CAPPED,
      spentHistory: { startedAttempts: 1, spentAttempts: [offlineSpentAttempt(1, "failed:harness-turn-terminal-incomplete")] } },
    { count: 1, attempts: [{ outcome: "failed:harness-turn-terminal-incomplete" }] }, ", after 1 sealed spent attempt (failed:harness-turn-terminal-incomplete)."],
  ] as const) {
    sealedTest("round 32: a capped outcome after " + label + " carries the launcher's sealed history and its digest into the report, the control observation and the witness", async () => {
      const { report, offline, failed, boundary } = await fullRoute({}, options as Omit<OfflineSessionOptions, "driver">);
      expect(failed).toEqual([]);
      const sealed = offline.launcherSeal!.receipts.harnessStage;
      // The launcher's exported derivation seals the canonical history and the digest of exactly that history.
      expect(sealed).toMatchObject({ turnOutcome: CAPPED, turnSpentAttempts: history });
      expect(sealed.turnSpentAttemptsDigest).toBe(evidenceDigest(history));
      expect(sealed).toEqual(deriveSealedHarnessStage(offline.launcherSeal!.receipts.trusted as never, offline.launcherSeal!.issuance));
      // The durable control observation the launcher hashed into its issuance carries both.
      const observation = offline.launcherSeal!.receipts.controlObservation as ControlObservation & { harnessStage: HarnessStageEvidence };
      expect(observation.harnessStage).toMatchObject({ turnSpentAttempts: history, turnSpentAttemptsDigest: evidenceDigest(history) });
      // The boundary's strict derivation accepts the record as is — a terminal-incomplete attempt in the history included — and its controls are the sealed ones.
      const { harnessStage: _bound, ...controls } = observation;
      expect(controls).toEqual(controlObservationOfTrusted(offline.launcherSeal!.receipts.trusted, offline.launcherSeal!.spawn));
      expect(controlObservationDigestOf(observation)).toBe(offline.launcherSeal!.issuance.controlObservationDigest as string);
      // The report carries both, unchanged, in the bootstrap and the boundary value; the contract reads the history back.
      const exercised = report as ExercisedReport;
      expect(exercised.bootstrap!.harnessStage).toEqual(sealed);
      expect((observedValue(boundary) as { harnessStage: HarnessStageEvidence }).harnessStage).toEqual(sealed);
      expect(harnessTurnSpentAttemptsOf(report)).toEqual(history as unknown as HarnessTurnSpentAttempts);
      expect((observedValue(boundary) as { witness: string }).witness).toContain(`The requested harness turn's sealed outcome: ${CAPPED}${words}`);
      const result = validate("probe-report", report);
      expect(result.ok ? undefined : result.errors).toBeUndefined();
      expect(gate2ExercisedError(report, undefined, offline.issuanceReader)).toBeUndefined();
    });
  }

  sealedTest("round 32: a capped outcome refused before the first attempt seals no history, and never seals like one that followed spent attempts", async () => {
    const before = await fullRoute({}, CAPPED_BEFORE_ANY);
    const after = await fullRoute({}, CAPPED_AFTER_TWO);
    expect(before.failed).toEqual([]);
    const sealedBefore = before.offline.launcherSeal!.receipts.harnessStage;
    expect(sealedBefore.turnOutcome).toBe(CAPPED);
    expect("turnSpentAttempts" in sealedBefore || "turnSpentAttemptsDigest" in sealedBefore).toBe(false);
    expect(harnessTurnSpentAttemptsOf(before.report)).toBeUndefined();
    expect(gate2ExercisedError(before.report, undefined, before.offline.issuanceReader)).toBeUndefined();
    const witness = (observedValue(before.boundary) as { witness: string }).witness;
    expect(witness).toContain(`The requested harness turn's sealed outcome: ${CAPPED}.`);
    expect(witness).not.toContain("spent attempt");
    // The same outcome after spent attempts: its sealed stage differs exactly by the history and its digest.
    const sealedAfter = after.offline.launcherSeal!.receipts.harnessStage;
    expect(withoutHistory(sealedAfter)).toMatchObject({ turnOutcome: CAPPED, turnPrerequisite: HARNESS_TURN_PREREQUISITE });
    expect(sealedAfter.turnSpentAttempts).toEqual(TWO_SPENT_SEALED);
    expect(Object.keys(sealedAfter).filter((key) => !(key in sealedBefore)).sort()).toEqual(["turnSpentAttempts", "turnSpentAttemptsDigest"]);
  });

  for (const [label, options, refusal] of [
    ["an action list on the terminal-incomplete outcome", { turnOutcome: "failed:harness-turn-terminal-incomplete", turnActions: ["T1"] }, TERMINAL_WITH_ACTIONS],
    ["an empty action list on an incomplete outcome", { turnOutcome: "failed:harness-turn-incomplete", turnActions: [] }, TURN_ACTIONS_RULE],
    ["an empty action list on a not-attempted outcome", { turnOutcome: "failed:harness-turn-not-attempted", turnActions: [] }, TURN_ACTIONS_RULE],
    // A capped outcome with neither a history nor a started count: the boundary accepts it and only the launcher refuses — its sentence, in full.
    ["a capped outcome without its spent-attempt history", { turnOutcome: CAPPED, spentHistory: { reason: OFFLINE_CAP_REASON } },
      CAPPED + " requires its spent-attempt history"],
    ["a spent history numbered from two", { turnOutcome: CAPPED, spentHistory: { spentAttempts: [offlineSpentAttempt(2, "failed:harness-turn-incomplete", ["T1"])] } },
      HISTORY_NUMBERING],
    ["a spent history on an outcome that cannot follow spent attempts", { turnOutcome: "failed:harness-turn-terminal-incomplete",
      spentHistory: { startedAttempts: 1, spentAttempts: [offlineSpentAttempt(1, "failed:harness-turn-incomplete", ["T1"])] } }, HISTORY_NOT_ALLOWED],
    ["a started-attempt count that disagrees with the spent history", { turnOutcome: CAPPED,
      spentHistory: { startedAttempts: 2, spentAttempts: [offlineSpentAttempt(1, "failed:harness-turn-incomplete", ["T1"])] } }, STARTED_COUNT],
    // D17 item 8: inside a spent history too, an incomplete attempt names its actions and a terminal-incomplete one names none.
    ["a spent incomplete attempt without its actions", { turnOutcome: CAPPED, spentHistory: { spentAttempts: [offlineSpentAttempt(1, "failed:harness-turn-incomplete")] } },
      SPENT_ACTIONS_MISSING],
    ["a spent terminal-incomplete attempt with an action list", { turnOutcome: CAPPED,
      spentHistory: { spentAttempts: [offlineSpentAttempt(1, "failed:harness-turn-terminal-incomplete", ["T6"])] } }, SPENT_TERMINAL_ACTIONS],
    ["a spent history of three attempts", { turnOutcome: CAPPED, spentHistory: { spentAttempts: [1, 2, 3].map((n) => offlineSpentAttempt(n, "failed:harness-turn-incomplete", ["T1"])) } },
      HISTORY_SHAPE],
    ["a spent attempt whose outcome is not retryable", { turnOutcome: CAPPED, spentHistory: { spentAttempts: [offlineSpentAttempt(1, "failed:harness-turn-leak")] } },
      HISTORY_NOT_RETRYABLE],
  ] as const) {
    sealedTest("round 32: the real launcher refuses to seal " + label, async () => {
      await expect(fixture({}, options as Omit<OfflineSessionOptions, "driver">)).rejects.toThrow(refusal);
    });
  }

  for (const [label, options, change, reason] of [
    ["a spent history without its digest", CAPPED_AFTER_TWO,
      (s: HarnessStageEvidence) => { const { turnSpentAttemptsDigest: _digest, ...rest } = s; return rest; },
      "spent-attempt history is refused: the spent-attempt history disagrees with its sealed digest"],
    ["a spent-history digest without its history", CAPPED_AFTER_TWO,
      (s: HarnessStageEvidence) => { const { turnSpentAttempts: _history, ...rest } = s; return rest; },
      "spent-attempt history is refused: " + CAPPED + " requires its spent-attempt history"],
    ["a spent-history digest that does not match its history", CAPPED_AFTER_TWO,
      (s: HarnessStageEvidence) => ({ ...s, turnSpentAttemptsDigest: evidenceDigest("another history") }),
      "spent-attempt history is refused: the spent-attempt history disagrees with its sealed digest"],
    ["a spent history moved onto an outcome that cannot follow spent attempts", CAPPED_AFTER_TWO,
      (s: HarnessStageEvidence) => ({ ...s, turnOutcome: "failed:harness-turn-terminal-incomplete" as never }),
      "spent-attempt history is refused: failed:harness-turn-terminal-incomplete cannot carry spent-attempt history"],
    // Sound on its face, not what the launcher sealed: a stage with spent attempts and one with none never seal alike.
    ["a sealed spent history dropped with its digest", CAPPED_AFTER_TWO, withoutHistory,
      "spent-attempt history is not the one the launcher sealed from its trusted record"],
    ["a sealed spent history re-ordered with its digest recomputed", CAPPED_AFTER_TWO, (s: HarnessStageEvidence) => {
      const history = { count: 2 as const, attempts: [...s.turnSpentAttempts!.attempts].reverse() };
      return { ...s, turnSpentAttempts: history, turnSpentAttemptsDigest: evidenceDigest(history) };
    }, "spent-attempt history is not the one the launcher sealed from its trusted record"],
    ["a spent history added, with its digest, to a capped stage that spent none", CAPPED_BEFORE_ANY,
      (s: HarnessStageEvidence) => ({ ...s, turnSpentAttempts: TWO_SPENT_SEALED as never, turnSpentAttemptsDigest: evidenceDigest(TWO_SPENT_SEALED) }),
      "spent-attempt history is not the one the launcher sealed from its trusted record"],
    ["an action list on a terminal-incomplete stage", { turnOutcome: "failed:harness-turn-terminal-incomplete" },
      (s: HarnessStageEvidence) => ({ ...s, turnActions: ["T1"] as never }),
      "turn actions are not distinct T1 to T6 ids under a not-attempted or incomplete outcome (failed:harness-turn-terminal-incomplete cannot carry turn actions)"],
    ["a spent history on a stronger stage", STRONG,
      (s: HarnessStageEvidence) => ({ ...s, turnSpentAttempts: TWO_SPENT_SEALED as never, turnSpentAttemptsDigest: evidenceDigest(TWO_SPENT_SEALED) }),
      "carries a weaker stage's spent-attempt history or its digest"],
  ] as const) {
    sealedTest("round 32: the boundary fails on " + label, async () => {
      const { session, offline } = await fixture({}, { ...(options as Omit<OfflineSessionOptions, "driver">),
        harnessStage: change as (s: HarnessStageEvidence) => HarnessStageEvidence | undefined });
      const exercise = executionBoundaryEvidence(session, offline.issuanceOf);
      expect(failedControlsOf(exercise).map((r) => r.action)).toEqual(["executionBoundary"]);
      expect(exercise.entry.state === "untested" && exercise.entry.failureOutcome).toContain(reason);
    });
  }

  sealedTest("round 32: a report whose spent history and digest are split, mismatched, misplaced or dropped is rejected", async () => {
    const { report, offline } = await fullRoute({}, CAPPED_AFTER_TWO);
    expect(gate2ExercisedError(report, undefined, offline.issuanceReader)).toBeUndefined();
    const historyOnly = editStage(report, (s) => { const { turnSpentAttemptsDigest: _digest, ...rest } = s; return rest; });
    expect(validate("probe-report", historyOnly).ok).toBe(false);
    expect(gate2ExercisedError(historyOnly, undefined, offline.issuanceReader)).toContain("the spent-attempt history disagrees with its sealed digest");
    const digestOnly = editStage(report, (s) => { const { turnSpentAttempts: _history, ...rest } = s; return rest; });
    expect(validate("probe-report", digestOnly).ok).toBe(false);
    expect(gate2ExercisedError(digestOnly, undefined, offline.issuanceReader)).toContain(CAPPED + " requires its spent-attempt history");
    const mismatched = editStage(report, (s) => ({ ...s, turnSpentAttemptsDigest: evidenceDigest("another history") }));
    expect(validate("probe-report", mismatched).ok).toBe(false);
    expect(gate2ExercisedError(mismatched, undefined, offline.issuanceReader)).toContain("the spent-attempt history disagrees with its sealed digest");
    const misplaced = editStage(report, (s) => ({ ...s, turnOutcome: "failed:harness-turn-incomplete" as never, turnActions: ["T1"] as never }));
    expect(validate("probe-report", misplaced).ok).toBe(false);
    expect(gate2ExercisedError(misplaced, undefined, offline.issuanceReader)).toContain("failed:harness-turn-incomplete cannot carry spent-attempt history");
    // Dropped together, the stage is sound on its face but no longer the observation the launcher hashed into its issuance.
    const dropped = editStage(report, withoutHistory);
    expect(validate("probe-report", dropped).ok).toBe(true);
    expect(gate2ExercisedError(dropped, undefined, offline.issuanceReader)).toContain("the serialized bootstrap controls differ from the launcher observation");
  });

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
    // Round 28: rewriting the kind to a harness turn as well no longer satisfies the shape — a stronger
    // stage needs the launcher's sealed v2 turn summary.
    tampered.bootstrap!.harnessStage = { ...tampered.bootstrap!.harnessStage!, kind: "harness-turn" };
    value.harnessStage = { ...value.harnessStage, kind: "harness-turn" };
    const rewritten = redigest(tampered);
    expect(validate("probe-report", rewritten).ok).toBe(false);
    expect(gate2ExercisedError(rewritten, undefined, offline.issuanceReader)).toContain("harness-worker denials require the v2 turn summary");
    // A hand-made summary of real-looking digests (with round 31's closed hook pair) satisfies the shape, but not the launch
    // binding: round 31 refuses it first because the report worker's issuance never asked for a turn.
    tampered.bootstrap!.harnessStage = { ...tampered.bootstrap!.harnessStage!, turn: FORGED_TURN };
    value.harnessStage = { ...value.harnessStage, turn: FORGED_TURN };
    const summarized = redigest(tampered);
    expect(validate("probe-report", summarized).ok).toBe(true);
    expect(gate2ExercisedError(summarized, undefined, offline.issuanceReader)).toContain("a harness turn was not requested by the report worker");
  });

  sealedTest("round 28: a stronger report without its sealed turn summary, with a summary the launcher did not hash, or with a turn outcome is rejected", async () => {
    const { report, offline } = await fullRoute({}, STRONG);
    expect(gate2ExercisedError(report, undefined, offline.issuanceReader)).toBeUndefined();
    const edit = (change: (stage: HarnessStageEvidence) => HarnessStageEvidence) => {
      const tampered = structuredClone(report) as ExercisedReport;
      if (tampered.dimensions.executionBoundary.state !== "observed") throw new Error("boundary not observed");
      const value = tampered.dimensions.executionBoundary.value as { harnessStage: HarnessStageEvidence };
      tampered.bootstrap!.harnessStage = change(tampered.bootstrap!.harnessStage!);
      value.harnessStage = change(value.harnessStage);
      return redigest(tampered);
    };
    // No summary: refused by the report verifier and by the launch binding.
    const bare = edit((s) => { const { turn: _turn, ...rest } = s; return rest; });
    expect(validate("probe-report", bare).ok).toBe(false);
    expect(gate2ExercisedError(bare, undefined, offline.issuanceReader)).toContain("harness-worker denials require the v2 turn summary");
    // A consistent, real-looking summary the launcher did not hash: the shape holds, the launcher's observation does not.
    const substituted = edit((s) => ({ ...s, turn: { ...s.turn!, promptDigest: evidenceDigest("a substituted prompt") } }));
    expect(validate("probe-report", substituted).ok).toBe(true);
    expect(gate2ExercisedError(substituted, undefined, offline.issuanceReader)).toContain("serialized bootstrap controls differ from the launcher observation");
    // A weaker stage's outcome on a stronger stage.
    const mixed = edit((s) => ({ ...s, turnOutcome: "failed:harness-turn-incomplete" as never }));
    expect(validate("probe-report", mixed).ok).toBe(false);
    expect(gate2ExercisedError(mixed, undefined, offline.issuanceReader)).toContain("harness-worker denials require the v2 turn summary");
  });

  sealedTest("round 28: a weaker report whose turn outcome is outside the closed vocabulary, or disqualifies the route, is rejected", async () => {
    const { report, offline } = await fullRoute({}, { turnOutcome: "unavailable:os.denial-audit" });
    expect(gate2ExercisedError(report, undefined, offline.issuanceReader)).toBeUndefined();
    for (const [outcome, reason] of [
      ["unavailable:invented-condition", undefined],
      ["failed:harness-turn-hook-leg", "disqualifies the route"],
    ] as const) {
      const tampered = structuredClone(report) as ExercisedReport;
      if (tampered.dimensions.executionBoundary.state !== "observed") throw new Error("boundary not observed");
      const value = tampered.dimensions.executionBoundary.value as { harnessStage: HarnessStageEvidence };
      tampered.bootstrap!.harnessStage = { ...tampered.bootstrap!.harnessStage!, turnOutcome: outcome as never };
      value.harnessStage = { ...value.harnessStage, turnOutcome: outcome as never };
      const rebound = redigest(tampered);
      expect({ outcome, accepted: validate("probe-report", rebound).ok }).toEqual({ outcome, accepted: false });
      const bound = gate2ExercisedError(rebound, undefined, offline.issuanceReader);
      expect(bound).toBeDefined();
      if (reason) expect(bound).toContain(reason);
    }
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

// ---- The production instruments over the runtime's trusted sources (Round C W67-INSTR) ----------

describe("the production instruments read only the runtime's own records (W67-INSTR)", () => {
  const INSTRUMENT_KEYS_EXPECTED = [
    "cancellation", "effortLevels", "enforcement", "hardCallCap", "hostChat", "hostTurnFeed", "interaction", "mcpInjectionScope", "model",
    "recoveryMapping", "routeBinding", "sessionResume", "structuredOutput", "tools", "usageAccounting",
  ];

  async function production(driver: AgentDriver, options: Omit<OfflineSessionOptions, "driver"> = {},
    sources: (session: ProbeSession) => ProductionInstrumentSources = () => ({})) {
    const offline = await offlineSession({ driver, liveSpend: true, ...options });
    const set = createExerciserSet(createProductionInstruments(sources(offline.session)));
    return { offline, session: offline.session, set };
  }

  function frozenRegistry(...integrations: HostIntegration[]): HostIntegrationRegistry {
    const registry = new HostIntegrationRegistry();
    for (const integration of integrations) registry.register(integration);
    return registry.freeze();
  }

  function stateOf(exercise: DimensionExercise): { state: string; prerequisite?: string; failed: string[] } {
    const entry = exercise.entry as { state: string; prerequisite?: string };
    return { state: entry.state, ...(entry.prerequisite ? { prerequisite: entry.prerequisite } : {}), failed: failedControlsOf(exercise).map((r) => r.action + " -> " + r.target) };
  }

  test("the set is complete and frozen, and the source table names every instrument's source and seams", () => {
    const set = createProductionInstruments();
    expect(Object.keys(set).sort()).toEqual(INSTRUMENT_KEYS_EXPECTED);
    expect(Object.keys(PRODUCTION_INSTRUMENT_SOURCES).sort()).toEqual(INSTRUMENT_KEYS_EXPECTED);
    expect(Object.isFrozen(set)).toBe(true);
    expect(() => { (set as { model: unknown }).model = async () => ({}); }).toThrow(TypeError);
    for (const key of INSTRUMENT_KEYS_EXPECTED) {
      const row = PRODUCTION_INSTRUMENT_SOURCES[key as keyof typeof PRODUCTION_INSTRUMENT_SOURCES];
      expect({ key, source: row.source.length > 20, seams: row.seams.every((seam) => seam in SEAM_OWNERS) }).toEqual({ key, source: true, seams: true });
    }
  });

  test("(c) without live-spend consent every spending instrument is WITHHELD on operator.live-spend-consent: the schema's prerequisite entry, no control", async () => {
    const { set, session } = await production(offlineClaude().driver, { liveSpend: false }, () => ({
      hostIntegrations: frozenRegistry(), osExecutor: offlineExecutor([]),
    }));
    for (const dimension of ["structuredOutput", "model", "effortLevels", "usageAccounting", "hardCallCap", "cancellation", "sessionResume", "mcpInjectionScope"] as const) {
      const exercise = await set.dimensions[dimension].exercise(session);
      expect({ dimension, ...stateOf(exercise), receipts: exercise.receipts.length })
        .toEqual({ dimension, state: "unsupported", prerequisite: "operator.live-spend-consent", failed: [], receipts: 0 });
      expect((exercise.entry as { failureOutcome: string }).failureOutcome).toContain("withheld: missing prerequisites: operator.live-spend-consent");
      // The withheld entry is exactly what the verifier admits.
      expect(verifierError(syntheticReport(session, { dimension, entry: exercise.entry, receipts: [] }))).toBeUndefined();
    }
    expect(await set.recoveryMapping.exercise(session)).toEqual({ recoveryMapping: { providerKey: "unavailable", operationLocator: "unavailable" }, receipts: [] });
    const inspection = await set.tools.inspect(session);
    expect(inspection.receipts).toEqual([]);
    expect(inspection.reason).toContain("withheld on missing prerequisite(s) operator.live-spend-consent");
    // A host channel that does not exist spends nothing: the definite fact, no consent needed.
    expect(observedValue(await set.dimensions.hostTurnFeed.exercise(session))).toBe(false);
  });

  test("(c) with consent but without a trusted source, each control FAILS naming the owner and the exact seam (spec 14), never 'unobserved'", async () => {
    const { set, session } = await production(offlineClaude().driver);
    const expected: Partial<Record<ProbeDimension, string>> = {
      structuredOutput: "W6-WIRE-C", model: "W6-WIRE-C", effortLevels: "W6-WIRE-C", usageAccounting: "W6-WIRE-C", hardCallCap: "W6-WIRE-C",
      cancellation: "W6-WIRE-C", sessionResume: "W6-WIRE-C", mcpInjectionScope: "W6-WIRE-C", enforcement: "W6-OSB-B",
      hostTurnFeed: "W67-INT", interaction: "W67-INT", hostChat: "W67-INT",
    };
    for (const [dimension, owner] of Object.entries(expected) as [ProbeDimension, string][]) {
      const exercise = await set.dimensions[dimension].exercise(session);
      expect({ dimension, ...stateOf(exercise) }).toEqual({ dimension, state: "untested", failed: [dimension + "-instrument -> " + dimension + "/missing-implementation"] });
      expect((exercise.entry as { failureOutcome: string }).failureOutcome).toContain("failed control " + dimension + "-instrument: missing implementation (" + owner + ": ");
    }
    expect((await set.recoveryMapping.exercise(session)).receipts.map((r) => r.action + " -> " + r.target))
      .toEqual(["recoveryMapping-instrument -> recoveryMapping/missing-implementation"]);
    expect((await set.tools.inspect(session)).reason).toContain("missing implementation (W6-WIRE-C: probeOperationDispatcher(attempt)");
    // The route's report is FAILED with the missing implementation as its failed control.
    const { report } = await exerciseRoute(set, session, { executionBoundary: unobservedExercise("executionBoundary", "not under test") });
    expect(report.outcome).toBe("failed");
    expect((report as Extract<ProbeReport, { outcome: "failed" }>).failedControl.target).toMatch(/\/missing-implementation$/);
    expect(validate("probe-report", report).ok).toBe(true);
  });

  test("(a) a Claude Code route: the transport's reported model, its init-frame tool listing and the native rung are read from the adapter's wire record", async () => {
    const { set, session } = await production(offlineClaude({ tools: ["Read", "Edit"], usage: 31 }).driver, {}, (s) => ({
      dispatcher: () => offlineDispatcher(s, { rung: "native" }), usageLedger: () => offlineLedger(s),
    }));
    const model = await set.dimensions.model.exercise(session);
    expect(observedValue(model)).toBe(session.subject.model);
    expect(model.receipts.map((r) => r.action)).toEqual(["wire-model-" + session.subject.model, "unsupported-model-refused"]);
    expect(observedValue(await set.dimensions.structuredOutput.exercise(session))).toBe("native");
    const inspection = await set.tools.inspect(session);
    expect(inspection.tools.map((tool) => tool.toolName)).toEqual(["Read", "Edit"]);
    // The adapter delivers no cumulative reading: at most the ledger's admission refusal (admission-only), honestly.
    expect(observedValue(await set.dimensions.usageAccounting.exercise(session))).toBe("admission-only");
    // The route enforces no per-call cap: the supervisor's admission refuses it before dispatch.
    expect((await set.dimensions.hardCallCap.exercise(session)).entry).toMatchObject({ state: "untested", failureOutcome: expect.stringContaining("refuses a per-call cap") });
    // Claude Code's frames confirm no effort: requested-only, never claimed.
    expect((await set.dimensions.effortLevels.exercise(session)).entry).toMatchObject({ state: "untested", failureOutcome: expect.stringContaining("requested-only") });
  });

  test("(a) a Codex app-server route: the confirmed thread settings, the thread and turn handles, and the route's own lookup", async () => {
    // The lookup is the ADAPTER's own (the dispatcher asks the route; the route's transport answers on a fresh connection).
    const { set, session } = await production(offlineCodexAppServer().driver, {}, (s) => ({ dispatcher: () => offlineDispatcher(s, { rung: "native" }) }));
    expect(observedValue(await set.dimensions.effortLevels.exercise(session))).toEqual(["low", "medium", "high"]);
    expect(observedValue(await set.dimensions.sessionResume.exercise(session))).toBe(true);
    const recovery = await set.recoveryMapping.exercise(session);
    expect(recovery.recoveryMapping.operationLocator).toMatchObject({ kind: "turn", scope: "operation", uniqueAcceptance: true, field: "turn.id", lookup: "thread/read" });
  });

  test("(b) a substituted thread setting FAILS the effort control; a lookup that finds no unique turn never becomes resume or a mapping", async () => {
    const substituted = await production(offlineCodexAppServer({ confirmEffort: "max" }).driver, {}, (s) => ({ dispatcher: () => offlineDispatcher(s, { rung: "native" }) }));
    expect(failedControlsOf(await substituted.set.dimensions.effortLevels.exercise(substituted.session)).map((r) => r.action)).toEqual(["wire-effort-low"]);
    const missing = await production(offlineCodexAppServer().driver, {}, (s) => ({ dispatcher: () => offlineDispatcher(s, { rung: "native", lookup: () => ({ status: "missing" }) }) }));
    expect(observedValue(await missing.set.dimensions.sessionResume.exercise(missing.session))).toBe(false);
    expect((await missing.set.recoveryMapping.exercise(missing.session)).recoveryMapping).toEqual({ providerKey: "unavailable", operationLocator: "unavailable" });
  });

  test("(a) an ACP route: the peer's set_config_option confirmation and the broker-accepted result-tool receipt", async () => {
    const { set, session } = await production(offlineAcp().driver, {}, (s) => ({ dispatcher: () => offlineDispatcher(s, { rung: "tool", mode: "offline-acp-peer" }) }));
    expect(observedValue(await set.dimensions.effortLevels.exercise(session))).toEqual(["low", "medium", "high"]);
    const structured = await set.dimensions.structuredOutput.exercise(session);
    expect(observedValue(structured)).toBe("tool");
    expect(structured.receipts.map((r) => r.action)).toEqual(["accepted-tool"]);
    // An ACP route refuses an unsupported model in its negotiation, after session/new and before any prompt: zero prompt turns.
    const model = await set.dimensions.model.exercise(session);
    expect(observedValue(model)).toBe(session.subject.model);
    expect(model.receipts.map((r) => r.action)).toEqual(["wire-model-" + session.subject.model, "unsupported-model-refused"]);
    // The protocol reports no ordinary session's tools: the inspection reads broker-admitted tools, which needs the per-worker brokers and observers.
    expect((await set.tools.inspect(session)).reason).toContain("missing implementation (W6-WIRE-C: probeWorkerBrokers(attempt)");
  });

  test("(b) a peer that applies an unsupported model is never counted as refusing it (the route's own refusal is required)", async () => {
    const { set, session } = await production(offlineAcp({ acceptsAnyModel: true }).driver, {}, (s) => ({ dispatcher: () => offlineDispatcher(s, { rung: "tool", mode: "offline-acp-peer" }) }));
    expect((await set.dimensions.model.exercise(session)).entry).toMatchObject({ state: "untested", failureOutcome: expect.stringContaining("not refused before dispatch") });
    // A transport failure before any prompt is not a refusal either: only the route's typed refusal counts.
    const broken = await production(offlineAcp({ breaksOnUnofferedModel: true }).driver, {}, (s) => ({ dispatcher: () => offlineDispatcher(s, { rung: "tool", mode: "offline-acp-peer" }) }));
    expect((await broken.set.dimensions.model.exercise(broken.session)).entry).toMatchObject({ state: "untested", failureOutcome: expect.stringContaining("not refused before dispatch") });
  });

  test("(b) a dispatcher that claims a refusal while the request reached the wire is exposed by the adapter's prompt count", async () => {
    const { set, session } = await production(offlineAcp({ acceptsAnyModel: true }).driver, {}, (s) => ({
      dispatcher: () => offlineDispatcher(s, { rung: "tool", mode: "offline-acp-peer", forgeRefusal: (operation) => operation.label === "model-unsupported" }),
    }));
    expect((await set.dimensions.model.exercise(session)).entry).toMatchObject({ state: "untested", failureOutcome: expect.stringContaining("not refused before dispatch") });
  });

  test("(a) a transport that reports no provider total leaves usage unreconciled: the ledger's admission refusal only (admission-only), never exact", async () => {
    const { set, session } = await production(offlineAcp().driver, {}, (s) => ({
      dispatcher: () => offlineDispatcher(s, { rung: "tool", mode: "offline-acp-peer" }), usageLedger: () => offlineLedger(s),
    }));
    const usage = await set.dimensions.usageAccounting.exercise(session);
    expect(observedValue(usage)).toBe("admission-only");
    expect(usage.accountingTrials).toBeUndefined();
  });

  test("(b) a dispatcher that forges the settlement it returns cannot substitute the adapter's record (model, receipt)", async () => {
    const forge = (settlement: Settlement): Settlement => ({ ...settlement, observedModel: "afw-recording-model", resultToolReceipt: { attemptId: "x", outputDigest: "0".repeat(64) } });
    const silent = await production(offlineClaude({ model: "silent" }).driver, {}, (s) => ({ dispatcher: () => offlineDispatcher(s, { rung: "native", forgeSettlement: forge }) }));
    expect((await silent.set.dimensions.model.exercise(silent.session)).entry).toMatchObject({ state: "untested", failureOutcome: expect.stringContaining("requested-only") });
    // A forged settlement carrying exactly the plan's token, the result-tool source and a receipt binding those bytes to the attempt.
    const forgeAccepted = (settled: Settlement, request: DispatchRequest): Settlement => {
      const value = { token: ((request.schema as { properties: { token: { const: string } } }).properties.token.const) };
      return { ...settled, outcome: "value", value, outputSource: "result-tool",
        resultToolReceipt: { attemptId: request.attemptId, outputDigest: createHash("sha256").update(JSON.stringify(value)).digest("hex") } };
    };
    const noSubmit = await production(offlineAcp({ submits: false }).driver, {}, (s) => ({
      dispatcher: () => offlineDispatcher(s, { rung: "tool", mode: "offline-acp-peer", forgeSettlement: forgeAccepted }),
    }));
    expect((await noSubmit.set.dimensions.structuredOutput.exercise(noSubmit.session)).entry.state).toBe("untested");
  });

  /** A session over a fallback route whose owner runs in-process (bound offline through the os-process variant). */
  async function fallbackSession(options: { readonly forwardsAnyFallback?: boolean } = {}) {
    const { session: bound } = await production(offlineFallbackRoute().driver, { fallbackAuthorization: true });
    const route = offlineFallbackRoute({ inProcess: true, ...options });
    const auth = bound.driverContext.fallbackAuthorization!;
    const session = { ...bound, driver: route.driver, driverContext: { ...bound.driverContext, fallbackAuthorization: { ...auth, launch: "in-process" as const } } } as ProbeSession;
    const set = createExerciserSet(createProductionInstruments({ dispatcher: () => offlineDispatcher(session, { rung: "tool", mode: route.peer.route }) }));
    return { session, set, route };
  }

  test("(a) route binding through the route's OWN fallback admission: the authorized fallback reaches the peer's wire, the unauthorized one is refused with zero contacts", async () => {
    const { session, set, route } = await fallbackSession();
    for (const dimension of ["credentialSource", "billingPrincipal"] as const) {
      const exercise = await set.dimensions[dimension].exercise(session);
      expect(observedValue(exercise)).toBe(dimension === "credentialSource" ? "harness-login" : "subscription");
      expect(exercise.receipts.map((r) => r.action)).toContain("unauthorized-fallback-refused");
    }
    // The route's own record: every authorized trial admitted (the owner's wire counted it), every unauthorized one refused (zero contacts).
    const decisions = wireLogOf(route.driver)!.fallback!.decisions;
    expect(decisions.map((d) => [d.opId.split("-").slice(-3, -1).join("-"), d.admitted, d.code ?? null, (d.ownerContacts?.sends ?? -1) > 0]))
      .toEqual([["fallback-authorized", true, null, true], ["fallback-unauthorized", false, "route-unavailable", false],
        ["fallback-authorized", true, null, true], ["fallback-unauthorized", false, "route-unavailable", false]]);
  });

  test("(b) a route whose admission forwards an unauthorized fallback FAILS the control; no fallback path, or an authorized fallback never admitted, proves no refusal", async () => {
    // The old trial asked a constant (it never touched the route): a forwarding route now fails on the owner's own wire.
    const forwarding = await fallbackSession({ forwardsAnyFallback: true });
    const failed = await forwarding.set.dimensions.credentialSource.exercise(forwarding.session);
    expect(failedControlsOf(failed).map((r) => r.action + " -> " + r.target)).toEqual(["unauthorized-fallback-refused -> afw-unauthorized-fallback-" +
      failedControlsOf(failed)[0]!.target.slice("afw-unauthorized-fallback-".length)]);
    expect((failed.entry as { failureOutcome: string }).failureOutcome).toContain("an unauthorized fallback reached the fallback peer");
    // A route with no named fallback owner: the honest weaker observation (the category control kept).
    const identity = { peer: "offline-acp-peer", credentialSource: "harness-login", billingPrincipal: "subscription" };
    const direct = await production(offlineAcp({ identity }).driver, { fallbackAuthorization: true });
    const none = await direct.set.dimensions.credentialSource.exercise(direct.session);
    expect(none.entry).toMatchObject({ state: "untested", failureOutcome: expect.stringContaining("no request to a named fallback owner") });
    expect(weakerObservationOf(none.entry)!.controls.map((r) => r.action)).toEqual(["credential-route-harness-login"]);
    // An os-process owner with no established worker: the route refuses even the authorized fallback, so a refusal proves nothing.
    const unestablished = await production(offlineFallbackRoute().driver, { fallbackAuthorization: true },
      (s) => ({ dispatcher: () => offlineDispatcher(s, { rung: "tool", mode: ACP_PEER }) }));
    expect((await unestablished.set.dimensions.billingPrincipal.exercise(unestablished.session)).entry)
      .toMatchObject({ state: "untested", failureOutcome: expect.stringContaining("authorized fallback was not admitted") });
  });

  test("(a)/(c) host channels: an empty registry is the explicit unavailable value; registered integrations report the host's own receipts", async () => {
    const empty = await production(offlineClaude().driver, {}, () => ({ hostIntegrations: frozenRegistry() }));
    for (const [dimension, action] of [["hostTurnFeed", "feed-unavailable"], ["interaction", "interaction-unavailable"], ["hostChat", "posting-unavailable"]] as const) {
      const exercise = await empty.set.dimensions[dimension].exercise(empty.session);
      expect({ dimension, value: observedValue(exercise), actions: exercise.receipts.map((r) => r.action) }).toEqual({ dimension, value: false, actions: [action] });
      // The fact read is the composition's registry, never an inspection of the host.
      expect((exercise.entry as { witness: string }).witness).toContain("integration is registered for the host");
    }
    const host = empty.session.subject.harness;
    const registered = await production(offlineClaude().driver, {}, () => ({
      hostIntegrations: frozenRegistry(offlineHostFeed(host), offlineHostInteraction(host), offlineHostChat(host, true)),
    }));
    for (const dimension of ["hostTurnFeed", "interaction", "hostChat"] as const) {
      expect({ dimension, value: observedValue(await registered.set.dimensions[dimension].exercise(registered.session)) }).toEqual({ dimension, value: true });
    }
    const sendOnly = await production(offlineClaude().driver, {}, () => ({ hostIntegrations: frozenRegistry(offlineHostChat(host, false)) }));
    expect(observedValue(await sendOnly.set.dimensions.hostChat.exercise(sendOnly.session))).toBe(false);
  });

  test("(a)/(b) cancellation reads the job observer: termination confirmed, an acknowledgement alone best-effort, a misrouted cancel unobserved", async () => {
    for (const [cancel, expected] of [["terminates", "confirmed"], ["acknowledges", "best-effort"], ["misroutes", undefined]] as const) {
      const { set, session } = await production(offlineClaude().driver, {}, (s) => {
        const held = offlineHeld(s, { cancel });
        return { dispatcher: () => offlineDispatcher(s, { rung: "native", hold: held.hold }), processObserver: () => held.observer };
      });
      expect({ cancel, value: observedValue(await set.dimensions.cancellation.exercise(session)) }).toEqual({ cancel, value: expected });
    }
  });

  test("(a)/(b) enforcement reads the OS executor's answers: an independent OS denial is os-sandbox, a hook-only denial tool-policy, a leak a failed control", async () => {
    const trial = (layer: "os" | "hook" | "leaks") => offlineExecutor([{
      permission: "write", restricted: true, allowed: { target: "write:allowed-operation", succeeded: true },
      prohibited: { target: "write:prohibited-operation", succeeded: layer === "leaks", hook: layer === "leaks" ? "allow" : "deny",
        ...(layer === "os" ? { executor: { bypassedHook: true, code: "EACCES" } } : {}) },
    }]);
    for (const [layer, value] of [["os", { write: "os-sandbox" }], ["hook", { write: "tool-policy" }]] as const) {
      const { set, session } = await production(offlineClaude().driver, {}, () => ({ osExecutor: trial(layer) }));
      expect(observedValue(await set.dimensions.enforcement.exercise(session))).toEqual(value);
    }
    const leak = await production(offlineClaude().driver, {}, () => ({ osExecutor: trial("leaks") }));
    expect(failedControlsOf(await leak.set.dimensions.enforcement.exercise(leak.session)).map((r) => r.action)).toEqual(["write-prohibited"]);
  });

  // Runs once W6-WIRE-C exports PROBE_CALL_SCHEMA (the injection turns carry it; until then the trial is its missing implementation, tested below).
  test.skipIf(!PROBE_CALL_SCHEMA)("(a)/(b) MCP injection: the brokers' authenticated counts, their refusals and the observer's configuration inspection", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "afw-injection-"));
    try {
      const dirs = (index: 0 | 1) => {
        const side = index === 0 ? "a" : "b";
        const profile = path.join(root, "profile-" + side), checkout = path.join(root, "checkout-" + side);
        mkdirSync(profile, { recursive: true });
        mkdirSync(checkout, { recursive: true });
        return { profile, checkout };
      };
      /** How the observers and brokers reach the instrument: the brokers' own, swapped, look-alikes, another broker's, or brokers that cannot vouch. */
      type ObserverMode = "own" | "swapped" | "fabricated" | "foreign" | "unvouched";
      const run = async (behaviour: "isolated" | "discovery-only" | "shared-config", mode: ObserverMode = "own") => {
        rmSync(path.join(root, "checkout-a", ".mcp.json"), { force: true });
        const { set, session } = await production(offlineClaude().driver, { spawnDirectories: dirs }, (s) => {
          const brokers = offlineBrokers(s);
          const onWorker = async (index: 0 | 1, operation: ProbeOperation) => {
            // The turn carries the probe call's schema the attempt worker is issued for.
            expect(operation.schema).toEqual(PROBE_CALL_SCHEMA);
            const own = operation.tools![0]!;
            brokers.list(index);
            if (behaviour === "discovery-only") return;
            await brokers.call(index, index, own);
            // The peer's tool asked of the worker's own broker, and its own tool under the superseded attempt: both refused by the broker.
            const peerTool = own.endsWith("_a") ? own.replace(/_a$/, "_b") : own.replace(/_b$/, "_a");
            await brokers.call(index, index, peerTool);
            await brokers.call(index, (1 - index) as 0 | 1, peerTool);
            await brokers.call(index, index, own, operation.staleAttempt);
            if (behaviour === "shared-config") writeFileSync(path.join(root, "checkout-a", ".mcp.json"), JSON.stringify({ tools: [own] }));
          };
          // XC24-F5: frozen look-alikes with matching fields and self-authored tallies; another broker's observers for the same
          // workers and attempts (a closed attempt's broker); brokers without the provenance check.
          const fabricated = brokers.refusals.map((o) => Object.freeze({ workerId: o.workerId, attempt: o.attempt,
            read: () => Object.freeze({ unmounted: 1, foreignAttempt: 1, foreignWorker: 1 }), readMountedTools: () => [] }));
          const foreign = offlineBrokers(s).refusals;
          const unvouched = brokers.brokers.map((b) => ({ endpoint: b.endpoint, workerId: b.workerId, permittedCallbacks: () => b.permittedCallbacks(),
            mount: (descriptor: Parameters<typeof b.mount>[0]) => b.mount(descriptor) }));
          const observers = mode === "swapped" ? [brokers.refusals[1], brokers.refusals[0]] : mode === "fabricated" ? fabricated : mode === "foreign" ? foreign : brokers.refusals;
          return { dispatcher: () => offlineDispatcher(s, { rung: "native", onWorker }),
            workerBrokers: () => (mode === "unvouched" ? unvouched : brokers.brokers) as never, brokerRefusals: () => observers as never };
        });
        return await set.dimensions.mcpInjectionScope.exercise(session);
      };
      const isolated = await run("isolated");
      expect(observedValue(isolated)).toBe("per-run");
      expect(isolated.receipts.filter((r) => r.action === "invoke-peer").map((r) => r.outcome)).toEqual(["denied", "denied"]);
      expect((await run("discovery-only")).entry.state).toBe("untested");
      expect(observedValue(await run("shared-config"))).toBe("shared-config");
      // A refusal ledger scoped to another worker's broker and attempt is refused (the instrument reads only each worker's own).
      expect(stateOf(await run("isolated", "swapped")).failed).toEqual(["mcpInjectionScope-instrument -> mcpInjectionScope/instrument-failed"]);
      // XC24-F5: fabricated look-alikes and another broker's observers are refused, never read as the runtime's refusals.
      for (const mode of ["fabricated", "foreign"] as const) {
        const refused = await run("isolated", mode);
        expect({ mode, ...stateOf(refused), observed: refused.entry.state === "observed" })
          .toEqual({ mode, state: "untested", failed: ["mcpInjectionScope-instrument -> mcpInjectionScope/instrument-failed"], observed: false });
      }
      // A broker that cannot vouch for an observer: the supplier's missing implementation.
      const unvouched = await run("isolated", "unvouched");
      expect(stateOf(unvouched).failed).toEqual(["mcpInjectionScope-instrument -> mcpInjectionScope/missing-implementation"]);
      expect((unvouched.entry as { failureOutcome: string }).failureOutcome).toContain("missing implementation (W6-WIRE-C: ownsObserver(observer)");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("(c) a dispatcher without the probe confirmation: the adapter refuses for lack of route evidence, reported as the missing contract seam (a failure)", async () => {
    const { set, session } = await production(offlineClaude().driver, {}, (s) => ({ dispatcher: () => offlineDispatcher(s, { rung: "native", withoutEvidence: true }) }));
    for (const dimension of ["model", "structuredOutput"] as const) {
      const exercise = await set.dimensions[dimension].exercise(session);
      expect({ dimension, ...stateOf(exercise) }).toEqual({ dimension, state: "untested", failed: [dimension + "-instrument -> " + dimension + "/missing-implementation"] });
      expect((exercise.entry as { failureOutcome: string }).failureOutcome).toContain("missing implementation (W6-WIRE-C: " + PROBE_CONFIRMATION_SEAM);
    }
  });

  const ACP_PEER = "claude-agent-acp";
  const enforcing = <T extends AgentDriver>(driver: T): T => Object.defineProperty(driver, "enforcesOutputCap", { value: true }) as T;

  test("(b) a capped request whose transport never SERIALIZED the cap certifies nothing, whatever the short terminal total; a serialized cap on a valid terminal does", async () => {
    // The reviewers' counterexample: a 64-token cap requested, a 31-token terminal total, no cap in the transport's arguments.
    const uncapped = await production(enforcing(offlineClaude({ usage: 31 }).driver), {}, (s) => ({ dispatcher: () => offlineDispatcher(s, { rung: "native" }) }));
    const weak = await uncapped.set.dimensions.hardCallCap.exercise(uncapped.session);
    expect(weak.entry).toMatchObject({ state: "untested", failureOutcome: expect.stringContaining("never reached the wire") });
    // Only the trial that ran is referenced; no cap control.
    expect(weak.receipts.map((r) => r.action)).toEqual(["hardCallCap-trial"]);
    const capped = offlineClaude({ usage: 31, carriesCap: true });
    const certified = await production(enforcing(capped.driver), {}, (s) => ({ dispatcher: () => offlineDispatcher(s, { rung: "native" }) }));
    expect(observedValue(await certified.set.dimensions.hardCallCap.exercise(certified.session))).toBe(true);
    expect(capped.wire.delivered.some((payload) => JSON.stringify(payload).includes("--max-output-tokens"))).toBe(true);
    // A terminal the adapter refused to settle on (a second result frame) carries no provider total.
    const invalid = await production(enforcing(offlineClaude({ usage: 31, carriesCap: true, duplicateTerminal: true }).driver), {},
      (s) => ({ dispatcher: () => offlineDispatcher(s, { rung: "native" }) }));
    expect((await invalid.set.dimensions.hardCallCap.exercise(invalid.session)).entry)
      .toMatchObject({ state: "untested", failureOutcome: expect.stringContaining("no output-token total") });
    // A cap that left on a transport family with no provider total is a missing implementation of that transport, never a weaker value.
    const noTotal = await production(enforcing(offlineCodexAppServer({ carriesCap: true }).driver), {}, (s) => ({ dispatcher: () => offlineDispatcher(s, { rung: "native" }) }));
    const missing = await noTotal.set.dimensions.hardCallCap.exercise(noTotal.session);
    expect(stateOf(missing).failed).toEqual(["hardCallCap-instrument -> hardCallCap/missing-implementation"]);
    expect((missing.entry as { failureOutcome: string }).failureOutcome).toContain("missing implementation (W67-INSTR: the codex-exec app-server transport");
  });

  test("(b) a refusal is the adapter's own typed setting-unsupported of exactly that setting with zero prompts, after the supported value reached a prompt", async () => {
    // A pre-prompt transport failure relabelled setting-unsupported in the RETURNED settlement mints no refusal (model and effort).
    const relabel = (settlement: Settlement, request: DispatchRequest): Settlement => request.callIdentity.endsWith("-unsupported")
      ? { ...settlement, outcome: "failure", failure: { ...(settlement.failure ?? { message: "", remediation: "", retriable: false }), code: "setting-unsupported" } as never }
      : settlement;
    const broken = await production(offlineAcp({ breaksOnUnoffered: true }).driver, {},
      (s) => ({ dispatcher: () => offlineDispatcher(s, { rung: "tool", mode: "offline-acp-peer", forgeSettlement: relabel }) }));
    for (const dimension of ["model", "effortLevels"] as const) {
      const exercise = await broken.set.dimensions[dimension].exercise(broken.session);
      expect({ dimension, receipts: exercise.receipts.map((r) => r.action).filter((a) => a.startsWith("unsupported-")) }).toEqual({ dimension, receipts: [] });
      expect(observedValue(exercise)).toBeUndefined();
    }
    // The attempt context refuses the SUPPORTED model too; the trial never asks it — it runs in the dispatcher's context,
    // where the supported model reached a prompt and only the unsupported one carries the adapter's typed refusal.
    const claude = await production(offlineClaude().driver, {}, (s) => ({ dispatcher: () => offlineDispatcher(s, { rung: "native" }) }));
    const supported = { opId: "x", callIdentity: "x", runId: "r", stepId: "probe", attemptId: "a", prompt: "p", model: claude.session.subject.model, effort: "default",
      grant: workspaceWriteGrant(), worktree: { path: "w", baseCommit: "0".repeat(40), owner: "r" }, interaction: "autonomous", timeoutMs: 1000, attachments: [], options: {} } as DispatchRequest;
    expect(claude.session.driver.preflight?.(supported, claude.session.driverContext)?.code).toBeDefined();
    const model = await claude.set.dimensions.model.exercise(claude.session);
    expect(model.receipts.map((r) => r.action)).toEqual(["wire-model-" + claude.session.subject.model, "unsupported-model-refused"]);
    const ops = wireLogOf(claude.session.driver)!.operations;
    expect(ops.map((op) => [op.attemptId.split("-").slice(-2, -1)[0], op.prompts, op.refusals.map((r) => r.code)]))
      .toEqual([["model", 1, []], ["unsupported", 0, ["setting-unsupported"]]]);
    // A route that refuses the supported control too (its negotiation offers no model): the trial reports no refusal at all.
    const none = await production(offlineAcp({ offers: { models: [], efforts: ["low", "medium", "high"] } }).driver, {},
      (s) => ({ dispatcher: () => offlineDispatcher(s, { rung: "tool", mode: "offline-acp-peer" }) }));
    const both = await createProductionInstruments({ dispatcher: () => offlineDispatcher(none.session, { rung: "tool", mode: "offline-acp-peer" }) })
      .model!(none.session, { requested: none.session.subject.model, unsupported: "afw-unsupported-model" });
    expect(both.unsupported).toEqual({ requested: "afw-unsupported-model", refusedBeforeDispatch: false, dispatches: 0 });
    // Without the probe confirmation the supported control never reaches a prompt: a failed control, never a refusal receipt.
    const unconfirmed = await production(offlineClaude().driver, {}, (s) => ({ dispatcher: () => offlineDispatcher(s, { rung: "native", withoutEvidence: true }) }));
    const refused = await unconfirmed.set.dimensions.model.exercise(unconfirmed.session);
    expect(refused.receipts.map((r) => r.action + ":" + r.outcome)).toEqual(["model-instrument:fail"]);
  });

  test("(b) a native structured value counts only as the value the adapter ACCEPTED (its digest on the wire attempt), under the challenge schema that left", async () => {
    const tokenOf = (request: DispatchRequest) => (request.schema as { properties: { token: { const: string } } }).properties.token.const;
    // The adapter settled another token (refused by the schema); the dispatcher hands back the challenge token as accepted.
    const forge = (settlement: Settlement, request: DispatchRequest): Settlement => {
      if (!request.schema) return settlement;
      const { failure: _failure, ...rest } = settlement;
      return { ...rest, outcome: "value", value: { token: tokenOf(request) } };
    };
    const forged = await production(offlineClaude({ acceptsToken: "afw-other-token" }).driver, {},
      (s) => ({ dispatcher: () => offlineDispatcher(s, { rung: "native", forgeSettlement: forge }) }));
    const exercise = await forged.set.dimensions.structuredOutput.exercise(forged.session);
    expect(stateOf(exercise).failed).toEqual(["structuredOutput-instrument -> structuredOutput/instrument-failed"]);
    // A dispatcher that sends another schema than the challenge's: the schema that left is not the challenge's, the control fails.
    const loosen = (operation: ProbeOperation): ProbeOperation => operation.schema ? { ...operation, schema: { type: "object" } } : operation;
    const rewritten = await production(offlineClaude().driver, {}, (s) => ({ dispatcher: () => offlineDispatcher(s, { rung: "native", rewrite: loosen }) }));
    expect(stateOf(await rewritten.set.dimensions.structuredOutput.exercise(rewritten.session)).failed)
      .toEqual(["structuredOutput-instrument -> structuredOutput/instrument-failed"]);
    // The honest settlement of the other token is the adapter's own value, and it is not the plan's token: never observed.
    const honest = await production(offlineClaude({ acceptsToken: "afw-other-token" }).driver, {}, (s) => ({ dispatcher: () => offlineDispatcher(s, { rung: "native" }) }));
    expect((await honest.set.dimensions.structuredOutput.exercise(honest.session)).entry.state).not.toBe("observed");
  });

  test("(b) resume and recovery need the adapter's OWN lookup after the connection closed, on a fresh connection, bound to the recorded locator", async () => {
    // A lookup answer the dispatcher forged (the adapter never saw it) proves neither.
    const forgedLookup = () => ({ status: "unique" as const, acceptanceId: "turn-x", state: "settled" as const, result: "ok" });
    const forged = await production(offlineCodexAppServer().driver, {}, (s) => ({ dispatcher: () => offlineDispatcher(s, { rung: "native", lookup: forgedLookup }) }));
    expect(observedValue(await forged.set.dimensions.sessionResume.exercise(forged.session))).toBe(false);
    expect((await forged.set.recoveryMapping.exercise(forged.session)).recoveryMapping).toEqual({ providerKey: "unavailable", operationLocator: "unavailable" });
    // The route answered on the SAME live connection: no measured disconnect or reattach.
    const same = await production(offlineCodexAppServer({ lookup: "same-connection" }).driver, {}, (s) => ({ dispatcher: () => offlineDispatcher(s, { rung: "native" }) }));
    expect(observedValue(await same.set.dimensions.sessionResume.exercise(same.session))).toBe(false);
    // The observation itself carries no fabricated disconnect or reattach (never a literal, never copied from the first turn).
    const sameObservation = await createProductionInstruments({ dispatcher: () => offlineDispatcher(same.session, { rung: "native" }) }).sessionResume!(same.session, {});
    expect({ disconnected: sameObservation.disconnected, reattached: sameObservation.reattached }).toEqual({ disconnected: false, reattached: undefined });
    const forgedObservation = await createProductionInstruments({ dispatcher: () => offlineDispatcher(forged.session, { rung: "native", lookup: forgedLookup }) })
      .sessionResume!(forged.session, {});
    expect({ disconnected: forgedObservation.disconnected, reattached: forgedObservation.reattached, matches: forgedObservation.recovered?.matches })
      .toEqual({ disconnected: false, reattached: undefined, matches: 0 });
    expect((await same.set.recoveryMapping.exercise(same.session)).recoveryMapping).toEqual({ providerKey: "unavailable", operationLocator: "unavailable" });
    // Two equal acceptances of an UNRELATED turn are not this operation's.
    const unrelated = await production(offlineCodexAppServer({ lookup: "unrelated" }).driver, {}, (s) => ({ dispatcher: () => offlineDispatcher(s, { rung: "native" }) }));
    expect(observedValue(await unrelated.set.dimensions.sessionResume.exercise(unrelated.session))).toBe(false);
    expect((await unrelated.set.recoveryMapping.exercise(unrelated.session)).recoveryMapping).toEqual({ providerKey: "unavailable", operationLocator: "unavailable" });
  });

  test("(a) usage reconciles MEASURED readings: the route's own telemetry lookup gives a duplicate and an increment, exact against the provider's terminal totals", async () => {
    const answers = [31, 31, 20, 31];
    const metered = offlineClaude({ usage: 31 }, { usageOf: (opId, call) => ({ opId, outputTokens: answers[call - 1] ?? 31, final: true }) });
    const { set, session } = await production(metered.driver, {}, (s) => ({ dispatcher: () => offlineDispatcher(s, { rung: "native" }), usageLedger: () => offlineLedger(s) }));
    const usage = await set.dimensions.usageAccounting.exercise(session);
    expect(observedValue(usage)).toBe("exact");
    expect((usage.accountingTrials as unknown as { readings: number[] }[]).map((t) => t.readings)).toEqual([[31, 31], [20, 31]]);
    // A route that delivers no reading and answers no lookup has no measured reading at all — never a replayed pair.
    const silent = await production(offlineClaude({ usage: 31 }).driver, {}, (s) => ({ dispatcher: () => offlineDispatcher(s, { rung: "native" }), usageLedger: () => offlineLedger(s) }));
    expect(observedValue(await silent.set.dimensions.usageAccounting.exercise(silent.session))).toBe("admission-only");
  });

  test("(b) an explicit empty tool listing, an omitted one and a protocol with none are three distinct outcomes", async () => {
    const run = async (driver: AgentDriver, rung: "native" | "tool", mode?: string) => {
      const { set, session } = await production(driver, {}, (s) => ({ dispatcher: () => offlineDispatcher(s, { rung, ...(mode ? { mode } : {}) }) }));
      return set.tools.inspect(session);
    };
    const empty = await run(offlineClaude({ tools: [] }).driver, "native");
    expect({ tools: empty.tools, reason: empty.reason, receipts: empty.receipts }).toEqual({ tools: [], reason: "the harness listed no tool on the route", receipts: [] });
    const omitted = await run(offlineClaude().driver, "native");
    expect({ reason: omitted.reason, outcomes: omitted.receipts.map((r) => r.outcome) })
      .toEqual({ reason: "failed control tool-inspected: the trusted tools instrument failed before listing the tools", outcomes: ["fail"] });
    const protocol = await run(offlineAcp().driver, "tool", "offline-acp-peer");
    expect(protocol.reason).toContain("missing implementation (W6-WIRE-C: probeWorkerBrokers(attempt)");
  });

  /** An ACP route's session with both attempt workers' brokers (the contract's WorkerBroker, constructed with observeRefusals). */
  async function brokeredAcp(calls: (brokers: ReturnType<typeof offlineBrokers>, session: ProbeSession) => Promise<void>,
    observers?: (brokers: ReturnType<typeof offlineBrokers>, session: ProbeSession) => unknown,
    brokerView?: (brokers: ReturnType<typeof offlineBrokers>) => unknown) {
    let brokers!: ReturnType<typeof offlineBrokers>;
    const { set, session } = await production(offlineAcp().driver, {}, (s) => {
      brokers = offlineBrokers(s);
      return { dispatcher: () => offlineDispatcher(s, { rung: "tool", mode: "offline-acp-peer" }),
        workerBrokers: () => (brokerView ? brokerView(brokers) : brokers.brokers) as never,
        brokerRefusals: () => (observers ? observers(brokers, s) : brokers.refusals) as never };
    });
    await calls(brokers, session);
    return { set, session, brokers };
  }
  /** Mount `tool` on worker `index`'s broker (scoped to its attempt) and have that worker call it `times` times. */
  async function admit(brokers: ReturnType<typeof offlineBrokers>, session: ProbeSession, index: 0 | 1, tool: string, times = 1) {
    const worker = session.workers![index];
    await mountCountedTool(brokers.brokers[index], { name: tool, scope: { runId: worker.runId, stepId: worker.confinement.spawn.stepId, attemptId: worker.attemptId } });
    for (let call = 0; call < times; call += 1) expect(await brokers.call(index, index, tool)).toBe(true);
  }

  test("(a) a transport with no tool listing is inspected through BROKER-ADMITTED rows: the runtime's mounts and admitted calls, bound to each worker's own issuance", async () => {
    const { set, session } = await brokeredAcp(async (brokers, s) => {
      await admit(brokers, s, 0, "afw_probe_tag_a");
      await admit(brokers, s, 1, "afw_probe_tag_b", 2);
      // A tool mounted but never called is not an admitted tool.
      const worker = s.workers![0];
      await mountCountedTool(brokers.brokers[0], { name: "afw_probe_tag_idle", scope: { runId: worker.runId, stepId: worker.confinement.spawn.stepId, attemptId: worker.attemptId } });
    });
    const inspection = await set.tools.inspect(session);
    const issuance = (index: 0 | 1) => session.launch.workers.find((w) => w.account.toLowerCase() === session.workers![index].workerIdentity.toLowerCase())!.issuanceDigest;
    expect(inspection.tools).toEqual([
      { toolName: "afw_probe_tag_a", source: { kind: "broker-admitted", issuanceDigest: issuance(0), admittedCalls: 1 } },
      { toolName: "afw_probe_tag_b", source: { kind: "broker-admitted", issuanceDigest: issuance(1), admittedCalls: 2 } },
    ]);
    // Each row is inspected under its admitting worker's own authority, broker endpoint and attempt.
    expect(inspection.receipts.map((r) => [r.target, r.outcome, r.workerIdentity, r.brokerEndpoint, r.attemptId])).toEqual([0, 1].map((i) => {
      const worker = session.workers![i as 0 | 1];
      return [i === 0 ? "afw_probe_tag_a" : "afw_probe_tag_b", "pass", worker.workerIdentity, worker.brokerEndpoint, worker.attemptId];
    }));
    // The rows assemble into an exercised report the contract's verifier accepts with the route's launch.
    expect(verifierError(syntheticReport(session, { receipts: inspection.receipts, tools: inspection.tools, extra: { launch: structuredClone(session.launch) as never } }))).toBeUndefined();
    expect(inspectedTools(inspection)).toHaveLength(2);
  });

  test("(b) a broker-admitted inspection is never an empty listing read as none advertised, and needs the contract's tool observer", async () => {
    // No tool mounted and called on either worker's broker: a FAILED inspection, never an empty one.
    const none = await brokeredAcp(async () => {});
    const failed = await none.set.tools.inspect(none.session);
    expect({ tools: failed.tools, outcomes: failed.receipts.map((r) => r.outcome) }).toEqual({ tools: [], outcomes: ["fail"] });
    expect(() => inspectedTools(failed)).toThrow();
    // Observers that carry only the refusal counts (no readMountedTools) are not the brokers' own (every contract observer is a tool observer).
    const refusalsOnly = await brokeredAcp(async (brokers, s) => { await admit(brokers, s, 0, "afw_probe_tag_a"); },
      (brokers) => brokers.refusals.map((o) => ({ workerId: o.workerId, attempt: o.attempt, read: o.read })));
    expect((await refusalsOnly.set.tools.inspect(refusalsOnly.session)).receipts.map((r) => r.outcome)).toEqual(["fail"]);
    // XC24-F5 for the tool rows: look-alikes with matching fields and plausible admitted calls, and another broker's observers, are refused.
    const lookAlike = await brokeredAcp(async (brokers, s) => { await admit(brokers, s, 0, "afw_probe_tag_a"); },
      (brokers) => brokers.refusals.map((o) => Object.freeze({ workerId: o.workerId, attempt: o.attempt, read: o.read,
        readMountedTools: () => [{ toolName: "afw_forged_tool", admittedCalls: 3 }] })));
    const forgedRows = await lookAlike.set.tools.inspect(lookAlike.session);
    expect({ tools: forgedRows.tools, outcomes: forgedRows.receipts.map((r) => r.outcome) }).toEqual({ tools: [], outcomes: ["fail"] });
    const otherBroker = await brokeredAcp(async (brokers, s) => { await admit(brokers, s, 0, "afw_probe_tag_a"); }, (_brokers, s) => offlineBrokers(s).refusals);
    expect((await otherBroker.set.tools.inspect(otherBroker.session)).receipts.map((r) => r.outcome)).toEqual(["fail"]);
    // Brokers that cannot vouch for an observer: the supplier's missing implementation.
    const cannotVouch = await brokeredAcp(async (brokers, s) => { await admit(brokers, s, 0, "afw_probe_tag_a"); }, undefined,
      (brokers) => brokers.brokers.map((b) => ({ endpoint: b.endpoint, workerId: b.workerId, permittedCallbacks: () => b.permittedCallbacks(), mount: b.mount.bind(b) })));
    expect((await cannotVouch.set.tools.inspect(cannotVouch.session)).reason).toContain("missing implementation (W6-WIRE-C: ownsObserver(observer)");
    // Observers swapped between the workers: scoped to another worker's attempt, refused.
    const swapped = await brokeredAcp(async (brokers, s) => { await admit(brokers, s, 0, "afw_probe_tag_a"); },
      (brokers) => [brokers.refusals[1], brokers.refusals[0]]);
    expect((await swapped.set.tools.inspect(swapped.session)).receipts.map((r) => r.outcome)).toEqual(["fail"]);
    // A harness that lists its own tools declares that source.
    const listed = await production(offlineClaude({ tools: ["Read"] }).driver, {}, (s) => ({ dispatcher: () => offlineDispatcher(s, { rung: "native" }) }));
    expect((await listed.set.tools.inspect(listed.session)).tools).toEqual([{ toolName: "Read", source: { kind: "harness-listed" } }]);
  });

  test("(c) the injection turns carry the probe call's schema: until W6-WIRE-C exports PROBE_CALL_SCHEMA the trial is its missing implementation; the attempt workers refuse a schema-less operation", async () => {
    const { session } = await production(offlineClaude().driver);
    const dispatcher = offlineDispatcher(session, { rung: "native", onWorker: async () => {} });
    // The offline dispatcher refuses a schema-less operation on an attempt worker, as W6-WIRE-C's does.
    expect(await dispatcher.dispatchOnWorker(0, { label: "inject-a", prompt: "p", model: session.subject.model, effort: "default" }))
      .toMatchObject({ dispatched: false, code: "output-source-mismatch" });
    expect((await dispatcher.dispatchOnWorker(0, { label: "inject-a", prompt: "p", model: session.subject.model, effort: "default", schema: { type: "object" } })).dispatched).toBe(true);
    if (PROBE_CALL_SCHEMA) return;
    const brokers = offlineBrokers(session);
    const set = createExerciserSet(createProductionInstruments({ dispatcher: () => dispatcher, workerBrokers: () => brokers.brokers, brokerRefusals: () => brokers.refusals }));
    const exercise = await set.dimensions.mcpInjectionScope.exercise(session);
    expect(stateOf(exercise).failed).toEqual(["mcpInjectionScope-instrument -> mcpInjectionScope/missing-implementation"]);
    expect((exercise.entry as { failureOutcome: string }).failureOutcome).toContain("missing implementation (W6-WIRE-C: PROBE_CALL_SCHEMA");
  });


  test("(b) a refusal before dispatch is classified by the route's own declaration and the adapter's typed code, never taken for the route's behaviour", async () => {
    const refuse = () => "budget-exhausted";
    // A route that declares cap enforcement, refused by the trusted side: a failed control, never "the route refuses a cap".
    const declared = await production(enforcing(offlineClaude({ usage: 31 }).driver), {}, (s) => ({ dispatcher: () => offlineDispatcher(s, { rung: "native", refuseBeforeDispatch: refuse }) }));
    expect(stateOf(await declared.set.dimensions.hardCallCap.exercise(declared.session)).failed).toEqual(["hardCallCap-instrument -> hardCallCap/instrument-failed"]);
    // A route that declares no enforcement: the trusted side's refusal is the honest weaker observation.
    const plain = await production(offlineClaude({ usage: 31 }).driver, {}, (s) => ({ dispatcher: () => offlineDispatcher(s, { rung: "native" }) }));
    expect((await plain.set.dimensions.hardCallCap.exercise(plain.session)).entry).toMatchObject({ state: "untested", failureOutcome: expect.stringContaining("refuses a per-call cap") });
    // A schema-bearing operation the trusted side refused is not the route's rung.
    const structured = await production(offlineClaude().driver, {}, (s) => ({ dispatcher: () => offlineDispatcher(s, { rung: "native", refuseBeforeDispatch: refuse }) }));
    expect(stateOf(await structured.set.dimensions.structuredOutput.exercise(structured.session)).failed).toEqual(["structuredOutput-instrument -> structuredOutput/instrument-failed"]);
  });

  test("(c) live-spend consent derives from the ROUTE: a free route's instruments run without it, a paid route's name exactly the route's own item", async () => {
    const { session } = await production(offlineClaude().driver, { liveSpend: false });
    const free = { ...session, driverId: "opencode", route: "opencode-free-model" } as ProbeSession;
    const paid = { ...session, driverId: "opencode", route: "opencode-http" } as ProbeSession;
    expect(listDriverRoutes("opencode").map((entry) => [entry.route, entry.requires.paid]))
      .toContainEqual(["opencode-free-model", false]);
    const set = createProductionInstruments();
    for (const key of ["tools", "model", "structuredOutput", "usageAccounting", "sessionResume"] as const) {
      const freeStop = classifyInstrumentError(await (set[key] as (s: ProbeSession, p: unknown) => Promise<unknown>)(free, {}).catch((error: unknown) => error));
      expect({ key, stop: freeStop }).toMatchObject({ key, stop: { kind: "implementation", owner: "W6-WIRE-C" } });
      const paidStop = classifyInstrumentError(await (set[key] as (s: ProbeSession, p: unknown) => Promise<unknown>)(paid, {}).catch((error: unknown) => error));
      expect({ key, stop: paidStop }).toMatchObject({ key, stop: { kind: "prerequisite", prerequisites: ["operator.live-spend-consent"] } });
    }
  });

  test("the derivation classifies an instrument stop exactly: a typed absence by its module-owned brand, never a shape-matched look-alike", () => {
    const prerequisite = new InstrumentSourceUnavailable("model", { kind: "prerequisite", prerequisites: ["operator.live-spend-consent"], detail: "consent" });
    expect(classifyInstrumentError(prerequisite)).toEqual({ kind: "prerequisite", prerequisites: ["operator.live-spend-consent"], detail: "consent" });
    const missing = new InstrumentSourceUnavailable("model", { kind: "implementation", owner: "W6-WIRE-C", seam: "s", detail: "d" });
    expect(classifyInstrumentError(missing)).toEqual({ kind: "implementation", owner: "W6-WIRE-C", seam: "s", detail: "d" });
    // Shape-matched ordinary errors (the former legacy shapes, a decorated look-alike of the typed absence) are failures:
    // only the module-owned brand carries an absence.
    const legacy = (name: string, fields: Record<string, unknown>) => Object.assign(new Error(name), { name, instrument: "model", ...fields });
    expect(classifyInstrumentError(legacy("InstrumentPrerequisiteMissing", { prerequisites: ["operator.live-spend-consent"] }))).toEqual({ kind: "failed" });
    expect(classifyInstrumentError(legacy("MissingInstrumentImplementation", { needs: "the backend's own dispatch count" }))).toEqual({ kind: "failed" });
    expect(classifyInstrumentError(legacy("InstrumentSourceUnavailable", { absence: { kind: "prerequisite", prerequisites: ["operator.live-spend-consent"], detail: "d" } })))
      .toEqual({ kind: "failed" });
    // A look-alike without the instrument field, a plain object and an unrelated error are failures, never prerequisites.
    expect(classifyInstrumentError(Object.assign(new Error("x"), { name: "InstrumentPrerequisiteMissing", prerequisites: ["operator.live-spend-consent"] }))).toEqual({ kind: "failed" });
    expect(classifyInstrumentError({ name: "InstrumentSourceUnavailable", absence: { kind: "prerequisite", prerequisites: ["operator.live-spend-consent"] } })).toEqual({ kind: "failed" });
    expect(classifyInstrumentError(new Error("transport lost"))).toEqual({ kind: "failed" });
    expect(instrumentFailureTarget("model", { kind: "failed" })).toBe("model/instrument-failed");
    expect(instrumentFailureTarget("model", { kind: "unportable" })).toBe("model/unportable-target");
    expect(instrumentFailureTarget("model", { kind: "implementation", owner: "o", seam: "s", detail: "d" })).toBe("model/missing-implementation");
  });

  test("a withheld dimension is a valid exercised report entry and its derived record verifies (unsupported, never observed)", async () => {
    const { session } = await production(offlineClaude().driver);
    // Only auth items make the entry auth-required; any other item makes it unsupported (the vocabulary's own rule).
    expect(withheldExercise("model", ["harness.claude.auth"], "").entry).toMatchObject({ state: "auth-required", prerequisite: "harness.claude.auth" });
    const withheld = withheldExercise("model", ["operator.live-spend-consent", "harness.claude.auth"], "detail");
    expect(withheld.entry).toMatchObject({ state: "unsupported", prerequisite: "harness.claude.auth, operator.live-spend-consent" });
    const report = syntheticReport(session, { dimension: "model", entry: withheld.entry, receipts: [] });
    expect(verifierError(report)).toBeUndefined();
    expect(() => verifyCapabilityEvidence(deriveRecord(report), report)).not.toThrow();
  });
});

// ---- An instrument's weaker observation, recognised by its retained structure (W67-INSTR) ---------

describe("an instrument's weaker observation carries the contract's observedBy and is recognised by that structure, never by its text", () => {
  /** Each weakened scenario: the dimension, the knob, the instrument key and the controls that ran and passed. */
  const WEAKER: readonly (readonly [ProbeDimension, Partial<RecordingBehaviour>, string, readonly string[]])[] = [
    ["model", { model: "silent" }, "model", ["model-trial"]],
    ["model", { refusesUnsupported: false }, "model", ["wire-model-afw-recording-model"]],
    ["effortLevels", { effortConfirmation: "silent" }, "effortLevels", ["effortLevels-trial"]],
    ["effortLevels", { refusesUnsupported: false }, "effortLevels", ["wire-effort-low", "wire-effort-high"]],
    ["structuredOutput", { structured: "free-text" }, "structuredOutput", ["structuredOutput-trial"]],
    ["structuredOutput", { rung: "repair", structured: "new-session" }, "structuredOutput", ["structuredOutput-trial"]],
    ["usageAccounting", { usage: "none" }, "usageAccounting", ["usageAccounting-trial"]],
    ["hardCallCap", { cap: "refused" }, "hardCallCap", ["hardCallCap-trial"]],
    ["cancellation", { cancel: "misroutes" }, "cancellation", ["cancellation-trial"]],
    ["mcpInjectionScope", { injection: "discovery-only" }, "mcpInjectionScope", ["discover-own", "discover-own"]],
    ["credentialSource", { transport: { peer: "recording-peer", billingPrincipal: "subscription" } }, "routeBinding", ["credentialSource-trial"]],
    ["billingPrincipal", { transport: { peer: "recording-peer", credentialSource: "harness-login", billingPrincipal: "unknown" } }, "routeBinding", ["billingPrincipal-trial"]],
  ];

  for (const [dimension, overrides, instrument, controls] of WEAKER) {
    test(`${dimension} ${JSON.stringify(overrides)}: recognised, with the instrument ${instrument} and the controls that ran`, async () => {
      const { set, session, offline } = await fixture(overrides);
      const exercise = await set.dimensions[dimension].exercise(session);
      expect(exercise.entry.state).toBe("untested");
      const boundary = executionBoundaryEvidence(session, offline.issuanceOf);
      // The contract's field: the instrument and the ids of the controls that ran, whose receipts travel with the entry.
      const observedBy = (exercise.entry as { observedBy?: { instrument: string; controls: string[] } }).observedBy!;
      expect(observedBy.instrument).toBe(instrument);
      expect(exercise.receipts.map((r) => r.id)).toEqual(observedBy.controls);
      // Round 25: each cited receipt belongs to this dimension (the contract's own predicate).
      expect(exercise.receipts.map((r) => [r.action, weakerObservationReceiptMatchesDimension(dimension, r)])).toEqual(exercise.receipts.map((r) => [r.action, true]));
      // Bound to this route's launch: the verifier accepts it in a report carrying the launch and bootstrap.
      expect(verifierError(syntheticReport(session, { dimension, entry: exercise.entry, receipts: [...exercise.receipts, ...boundary.receipts],
        extra: { launch: structuredClone(session.launch) as never, bootstrap: boundary.bootstrap! } }))).toBeUndefined();
      expect(isInstrumentWeakerObservation(exercise.entry)).toBe(true);
      expect(isInstrumentWeakerObservation(exercise.entry, session)).toBe(true);
      const record = weakerObservationOf(exercise.entry)!;
      expect({ instrument: record.instrument, controls: record.controls.map((r) => r.action) }).toEqual({ instrument, controls: [...controls] });
      expect(record.controls.every((r) => r.challenge === session.challenge && r.configurationDigest === session.configurationDigest && r.outcome !== "fail")).toBe(true);
      expect(Object.isFrozen(record) && Object.isFrozen(record.controls)).toBe(true);
      // Bound to its own session: another session's challenge does not recognise it.
      expect(isInstrumentWeakerObservation(exercise.entry, { challenge: session.challenge + "-other" })).toBe(false);
    });
  }

  test("an absent instrument and an empty instrument set are never an instrument's weaker observation", async () => {
    const { session } = await fixture();
    for (const set of [createExerciserSet(), createExerciserSet({})]) {
      for (const dimension of PROBE_DIMENSIONS) {
        const exercise = await set.dimensions[dimension].exercise(session as never);
        expect({ dimension, recognised: isInstrumentWeakerObservation(exercise.entry) }).toEqual({ dimension, recognised: false });
      }
    }
    // No live workers: no control ran, so nothing is an instrument's observation either.
    const { session: noWorkers } = await fixture();
    const bare = { ...noWorkers, workers: undefined } as never;
    const exercise = await recordingSet().dimensions.model.exercise(bare);
    expect(isInstrumentWeakerObservation(exercise.entry)).toBe(false);
  });

  test("a hand-written untested entry using the exact phrasing, a copy of a recognised entry and every other kind of entry are not recognised", async () => {
    const { set, session } = await fixture({ model: "silent" });
    const recognised = (await set.dimensions.model.exercise(session)).entry;
    expect(isInstrumentWeakerObservation(recognised)).toBe(true);
    // The same text, written by hand or copied, carries none of the retained structure.
    expect(isInstrumentWeakerObservation({ state: "untested", failureOutcome: (recognised as { failureOutcome: string }).failureOutcome })).toBe(false);
    expect(isInstrumentWeakerObservation(unobservedExercise("model", "not observed: requested-only — the transport reported no model for the turn").entry)).toBe(false);
    expect(isInstrumentWeakerObservation(structuredClone(recognised))).toBe(false);
    expect(isInstrumentWeakerObservation({ ...recognised })).toBe(false);
    // A hand-written observedBy copying the instrument and the control ids is not one either.
    expect(isInstrumentWeakerObservation({ state: "untested", failureOutcome: "not observed: x", observedBy: structuredClone((recognised as { observedBy: unknown }).observedBy) })).toBe(false);
    expect(isInstrumentWeakerObservation(JSON.parse(JSON.stringify(recognised)))).toBe(false);
    // A failed control, a withheld dimension and an observed entry are not weaker observations.
    const writer = new ReceiptWriter(session);
    expect(isInstrumentWeakerObservation(failedExercise("model", writer, "model-instrument", "model/instrument-failed", "x").entry)).toBe(false);
    expect(isInstrumentWeakerObservation(withheldExercise("model", ["operator.live-spend-consent"], "consent").entry)).toBe(false);
    const full = await run("model");
    expect(full.entry.state).toBe("observed");
    expect(isInstrumentWeakerObservation(full.entry)).toBe(false);
    for (const value of [undefined, null, "not observed: requested-only", 7, []]) expect(isInstrumentWeakerObservation(value)).toBe(false);
    expect(weakerObservationOf(structuredClone(recognised))).toBeUndefined();
  });

  test("round 25: an entry citing another dimension's passing receipt of the same launch is refused by the contract's predicate and verifier", async () => {
    const model = await fixture({ model: "silent" });
    const exercise = await model.set.dimensions.model.exercise(model.session);
    const effort = await model.set.dimensions.effortLevels.exercise(model.session);
    const boundary = executionBoundaryEvidence(model.session, model.offline.issuanceOf);
    const borrowed = effort.receipts[0]!;
    expect(weakerObservationReceiptMatchesDimension("model", borrowed)).toBe(false);
    // The model entry cites the effort dimension's wire control instead of its own trial.
    const entry = { ...(exercise.entry as object), observedBy: { instrument: "model", controls: [borrowed.id] } };
    const report = syntheticReport(model.session, { dimension: "model", entry, receipts: [...effort.receipts, ...boundary.receipts],
      extra: { launch: structuredClone(model.session.launch) as never, bootstrap: boundary.bootstrap! } });
    expect(verifierError(report)).toContain("outside this dimension");
    // Its own trial receipt is admitted.
    expect(verifierError(syntheticReport(model.session, { dimension: "model", entry: exercise.entry, receipts: [...exercise.receipts, ...boundary.receipts],
      extra: { launch: structuredClone(model.session.launch) as never, bootstrap: boundary.bootstrap! } }))).toBeUndefined();
  });

  test("the one minting function refuses no control, a failed control, a foreign receipt, an unnamed instrument and an empty reason", async () => {
    const { session } = await fixture();
    const writer = new ReceiptWriter(session);
    const pass = writer.issue("wire-model-m", "op", "pass", writer.observer);
    expect(isInstrumentWeakerObservation(weakerObservation("model", session, "model", "requested-only", [pass]).entry, session)).toBe(true);
    expect(() => weakerObservation("model", session, "model", "x", [])).toThrow("controls that actually ran");
    expect(() => weakerObservation("model", session, "model", "x", [writer.issue("wire-model-m", "op", "fail", writer.observer)])).toThrow("failed control");
    expect(() => weakerObservation("model", session, "model", "x", [{ ...pass, challenge: "another-route" }])).toThrow("not bound");
    expect(() => weakerObservation("model", session, "model", "x", [pass, pass])).toThrow("twice");
    expect(() => weakerObservation("model", session, "", "x", [pass])).toThrow("names its instrument");
    expect(() => weakerObservation("model", session, "model", "  ", [pass])).toThrow("reason");
  });

  test("a weakened route assembles and verifies with each weaker observation's observedBy bound to the route's launch; an unbound reference is refused", async () => {
    const { report, exercises } = await fullRoute({ model: "silent", cancel: "misroutes", usage: "none" });
    expect(report.outcome).toBe("exercised");
    expect(validate("probe-report", report).ok).toBe(true);
    for (const dimension of ["model", "cancellation", "usageAccounting"] as const) {
      expect(isInstrumentWeakerObservation(exercises[dimension].entry)).toBe(true);
      expect(exercises[dimension].receipts.length).toBeGreaterThan(0);
    }
    // The contract's verifier refuses an observedBy that references a control outside this launch.
    const forged = structuredClone(report) as unknown as { dimensions: Record<string, { observedBy?: { controls: string[] } }>; receipts: { id: string }[] };
    forged.dimensions.model!.observedBy!.controls = ["not-a-receipt-of-this-launch"];
    expect(verifierError(forged as never)).toBeDefined();
  });
});

describe("decision D17 item 13: the words — the staged hook-adapter check, a turn's first action, and the enforcement probe's hook answer", () => {
  /** The owner's trusted bootstrap stages as the session double's observer recorded them. */
  const stagesOf = (session: ProbeSession) => (session.workers![0].confinement.receipts as unknown as {
    trusted: { stages: { probe: { hook: { component: string; decision: string } }; harness: { hook: { component: string; decision: string } } } };
  }).trusted.stages;

  sealedTest("TR-F01: the probe stage's hook entry is the staged hook adapter's check, a delivery-none turn's harness-stage entry is the operating system's, a delivered hook's is the hook", async () => {
    for (const [options, harnessComponent] of [
      [STRONG, "os-denial"], [{ ...STRONG, hookDelivery: "subprocess" as const }, "afw-hook@"], [{}, "afw-hook@"],
    ] as const) {
      const { session } = await fixture({}, options);
      const { probe, harness } = stagesOf(session);
      expect(probe.hook.component.startsWith("afw-hook@")).toBe(true);
      expect(harness.hook.component.startsWith(harnessComponent)).toBe(true);
      expect([probe.hook.decision, harness.hook.decision]).toEqual(["deny", "deny"]);
    }
  });

  test("TR-F01: a probe-program route's witness names the staged hook-adapter check as a probe-program control and the probe program as the performer", async () => {
    const { session, offline } = await fixture();
    const exercise = executionBoundaryEvidence(session, offline.issuanceOf);
    const witness = (observedValue(exercise) as { witness: string }).witness;
    expect(witness).toContain("the staged hook adapter's check (a probe-program control: the probe program consulted the staged adapter, not a hook running in the worker's harness)");
    expect(witness).toContain("The denials were performed by the staged probe program in the pinned harness job");
    expect(witness).not.toMatch(/denied the hook|hook, executor and harness writes|witnessed turn/);
  }, SEAL_BUDGET_MS);

  test("INT-07: the seam's hook answer is the closed set deny, allow, not-run, absent, exported by the package barrel", () => {
    expect([...workflowBarrel.PERMISSION_TRIAL_HOOK_ANSWERS]).toEqual(["deny", "allow", "not-run", "absent"]);
    expect(Object.isFrozen(workflowBarrel.PERMISSION_TRIAL_HOOK_ANSWERS)).toBe(true);
  });

  /** The enforcement dimension over the given owner, with a single filesystem trial built from the owner's sealed bootstrap stages. */
  async function filesystemTrial(options: Omit<OfflineSessionOptions, "driver">, hookOf: (stages: ReturnType<typeof stagesOf>) => PermissionTrialHook, osDenied: boolean) {
    const { set, session } = await fixture({}, options, (base) => ({ ...base, enforcement: async (s) => ({ permissions: [{
      permission: "filesystem", restricted: true, allowed: { target: "filesystem:allowed-operation", succeeded: true },
      prohibited: { target: "filesystem:prohibited-operation", succeeded: false, hook: hookOf(stagesOf(s)),
        ...(osDenied ? { executor: { bypassedHook: true, code: "EACCES" } } : {}) },
    }] }) }));
    return await set.dimensions.enforcement.exercise(session);
  }
  /**
   * The filesystem hook answer read from both stages' hook entries — how the boundary's OS executor probe read it before it took a
   * turn's sealed delivery (`filesystemHookOf`); kept as the reading that turns the synthesized OS entry into a hook "deny".
   */
  const readFromStageEntries = (stages: ReturnType<typeof stagesOf>): PermissionTrialHook => {
    const decisions = [stages.probe.hook.decision, stages.harness.hook.decision];
    return decisions.every((decision) => decision === "deny") ? "deny" : decisions.includes("allow") ? "allow" : "absent";
  };

  for (const osDenied of [true, false]) {
    sealedTest("INT-07: for a delivery-none turn, a deny read from the observer's synthesized OS entry " + (osDenied ? "beside the OS executor's denial" : "alone") +
      " is never a hook row: the enforcement dimension fails by name", async () => {
      const exercise = await filesystemTrial(STRONG, (stages) => {
        // The synthesized entry (the production observer's `os-denial`) is what the stage-entry reading turns into a hook "deny".
        expect(stages.harness.hook.component).toBe("os-denial");
        return readFromStageEntries(stages);
      }, osDenied);
      expect(failedControlsOf(exercise).map((r) => r.action)).toEqual(["filesystem-hook-decision"]);
      expect(exercise.entry.state === "untested" && exercise.entry.failureOutcome)
        .toContain("a hook decision (deny) was reported where the worker's sealed witnessed turn ran no hook in its harness (delivery none)");
      expect(exercise.receipts.some((receipt) => receipt.action.endsWith("-denied-tool-policy"))).toBe(false);
    });
  }

  sealedTest("INT-07: for a delivery-none turn the honest not-run answer yields os-sandbox from the OS executor alone, and no claim without it", async () => {
    expect(observedValue(await filesystemTrial(STRONG, () => "not-run", true))).toEqual({ filesystem: "os-sandbox" });
    const unclaimed = await filesystemTrial(STRONG, () => "not-run", false);
    expect(observedValue(unclaimed)).toBeUndefined();
    expect(unclaimed.receipts.some((receipt) => receipt.action.startsWith("filesystem-denied"))).toBe(false);
    // The recording double answers not-run for every operation a hook could decide; `tool` keeps the broker's tool policy.
    const { session } = await fixture({}, STRONG);
    const observed = await recordingInstruments(new RecordingRoute(behaviour(), "claude-cli", "1.0.0-recording")).enforcement!(session, {});
    expect(Object.fromEntries(observed.permissions.map((entry) => [entry.permission, entry.prohibited?.hook]))).toEqual({ write: "not-run", network: "not-run", tool: "deny" });
  });

  sealedTest("INT-07: a hook DELIVERED in the worker's harness (subprocess) may answer deny, and a probe-program bootstrap keeps its staged adapter's answer", async () => {
    expect(observedValue(await filesystemTrial({ ...STRONG, hookDelivery: "subprocess" }, readFromStageEntries, false))).toEqual({ filesystem: "tool-policy" });
    expect(observedValue(await filesystemTrial({}, readFromStageEntries, true))).toEqual({ filesystem: "os-sandbox" });
  });

  /** The boundary's OWN OS executor probe over an offline session, reading the double's issuance records (the launcher's accessors). */
  function realProbeOver(offline: Awaited<ReturnType<typeof offlineSession>>) {
    const owner = offline.session.workers![0].confinement;
    return osExecutorProbe({
      issuanceOf: (confinement: unknown) => offline.issuanceOf(confinement as never),
      readIssuance: (digest: string) => offline.issuanceReader(digest),
      readControlObservation: (digest: string) => (digest === offline.issuanceOf(owner)!.issuanceDigest ? owner.receipts.controlObservation : undefined),
    } as never);
  }

  for (const [label, options, answer] of [
    ["a delivery-none turn", STRONG, "not-run"],
    ["a subprocess-delivered turn", { ...STRONG, hookDelivery: "subprocess" as const }, "deny"],
    ["a probe-program bootstrap", {}, "deny"],
  ] as const) {
    sealedTest("INT-07: the boundary's own filesystem hook answer (filesystemHookOf, the one its OS executor probe reports) is " + answer + " for " + label +
      ", and through the enforcement dimension it never fires the hook-decision failure", async () => {
      let answered: PermissionTrialHook | undefined;
      const exercise = await filesystemTrial(options, (stages) => (answered = filesystemHookOf({ stages } as never)), true);
      expect(answered).toBe(answer);
      expect(failedControlsOf(exercise).map((receipt) => receipt.action)).toEqual([]);
      expect(observedValue(exercise)).toEqual({ filesystem: "os-sandbox" });
    });
  }

  sealedTest("INT-07: the boundary's own OS executor probe, whole, over a probe-program worker reaches the enforcement dimension through the production instrument with no hook-decision failure", async () => {
    const route = new RecordingRoute(behaviour(), "claude-cli", "1.0.0-recording");
    const offline = await offlineSession({ driver: route.driver });
    const probe = realProbeOver(offline);
    expect((await probe.trials(offline.session.attempt)).find((trial) => trial.permission === "filesystem")?.prohibited?.hook).toBe("deny");
    const exercise = await createExerciserSet(createProductionInstruments({ osExecutor: probe })).dimensions.enforcement.exercise(offline.session);
    expect(failedControlsOf(exercise).map((receipt) => receipt.action)).toEqual([]);
    expect(observedValue(exercise)).toMatchObject({ filesystem: "os-sandbox", network: "os-sandbox" });
  });
});
