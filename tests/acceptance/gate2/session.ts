// The per-route GATE-2 session (plan phase-1-wave-6-7 sections 4 W6-PROBE deliverables 3
// and 4, and 5 steps 2-4; spec 12.2 and Decision 5).
//
// A route whose required items are all detected present runs FOR REAL:
//   1. the composition's probe-scoped production daemon is built (`Phase1Context.
//      daemonFactory`; Round C wires `createProbeScopedDaemon` with the real launcher);
//   2. its operator-only probe factory opens ONE attempt for the route — the real
//      launcher establishes both confined workers on the production descriptor and runs
//      the launcher-owned bootstrap; the attempt request asks for the harness turn
//      (`requestHarnessTurn`), which the factory forwards to the report worker only;
//   3. the handoff is checked by `verifyProbeAttempt` with its DEFAULT verifier (the
//      launcher's own live issuance), and only a verified attempt seeds the session
//      (`probeSessionFromAttempt`);
//   4. every injected exerciser runs in that session (all fifteen dimensions, the
//      recovery-mapping trials and the tool inspection), the attempt is closed (both
//      leases released on the launcher's fence witness) and the exercised report is
//      assembled with the attempt's launch binding and its digest. Its harness stage is
//      the one the launcher SEALED for the worker that asked (decision D13), carried
//      exactly: the stronger stage with its turn summary or the weaker one with its turn
//      outcome; the worker that did not ask carries no turn evidence at all.
//
// Every defect is a FAILED report, never `unsupported`: a missing exerciser set, a
// daemon or attempt that cannot be built, an attempt withheld although detection found
// every required item present (contradictory inputs), a handoff that does not verify,
// an exerciser that throws, a failed control, a lease that cannot be released.

import { randomBytes } from "node:crypto";
import {
  canonicalJson,
  exercisedSubjectError,
  launchChallengeOf,
  verifyRouteEvidence,
  type HarnessStageEvidence,
  type LaunchIssuanceReader,
  type Phase1DriverId,
  type ProbeReceipt,
  type ProbeReport,
  type ProbeSubject,
  type ProvisioningItemId,
} from "@afw/schemas";
import type { CrossRunControlEntry } from "@afw/workflow";
import {
  PROBE_DIMENSIONS,
  probeSessionFromAttempt,
  verifyProbeAttempt,
  type DimensionExercise,
  type DimensionExerciser,
  type ExerciserSet,
  type Phase1Context,
  type Phase1Daemon,
  type ProbeAttempt,
  type ProbeAttemptRequest,
  type ProbeSession,
} from "../lib/phase1.ts";
import {
  assembleExercised,
  deriveCapabilityRecord,
  engineBinding,
  engineFailure,
  failedReport,
  unavailableReport,
  type ReceiptBinding,
  type RouteExercise,
  type SealedHarnessStage,
} from "./assemble.ts";
import { carriesMachinePath, redactPaths } from "./paths.ts";

/**
 * The attempt worker whose harness stage a route's report uses (the execution boundary's
 * worker) and the ONLY worker GATE-2 asks a harness turn for (decision D13). The contract's
 * handoff binds the attempt's ask to this worker.
 */
export const HARNESS_TURN_WORKER = 0;

/**
 * THE one place GATE-2 asks for a witnessed harness turn (decision D13): the route's probe
 * attempt request carries `harnessTurn: "request"`. It is called once per route per attempt;
 * the probe factory forwards the ask to the establishment of worker `HARNESS_TURN_WORKER` only,
 * and no other establishment ever asks.
 */
export function requestHarnessTurn(request: Omit<ProbeAttemptRequest, "harnessTurn">): ProbeAttemptRequest {
  return { ...request, harnessTurn: "request" };
}

/**
 * The control actions a GATE-2 attempt is opened for (`ProbeAttemptRequest.controls`;
 * the attempt must authorize exactly these): one per dimension exerciser, the
 * recovery-mapping trials and the tool inspection.
 */
export const GATE2_PROBE_CONTROLS: readonly string[] = Object.freeze([
  ...PROBE_DIMENSIONS.map((dimension) => `dimension:${dimension}`),
  "recovery-mapping",
  "tool-inspection",
]);

/** The trusted, optional session inputs the composition root supplies (never a client). */
export interface Gate2SessionOptions {
  /**
   * The two-worker cross-run control-denial entries of an attempt (spec 7.2), produced by
   * the runner's privileged receivers acting as each worker principal while both
   * establishments are live (and, where the launcher seals them, bound into its issuance).
   * The session carries them (`ProbeSession.crossRun`) for the execution-boundary exerciser.
   * Absent: the session carries none, so the execution boundary cannot be observed.
   */
  readonly crossRunControls?: (attempt: ProbeAttempt) => Promise<readonly CrossRunControlEntry[]>;
}

/** One exercised-or-failed route the session produced. */
export interface SessionResult {
  readonly report: ProbeReport;
  /** An unavailable report's canonical prerequisite ids (the route's instrumented dimensions stopped only on them). */
  readonly prerequisites?: readonly ProvisioningItemId[];
  /** Diagnostics for a failure (redacted), kept beside the evidence, never evidence itself. */
  readonly diagnostics?: { readonly reason: string; readonly unverified?: ProbeReport };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * What the launcher sealed for each worker of a verified attempt: the harness stage bound into
 * its establishment's receipts (and with it the turn summary or turn outcome of an ask), and
 * whether that establishment asked — the launcher's own descriptor flag, never GATE-2's intention.
 */
function sealedHarnessStagesOf(attempt: ProbeAttempt): SealedHarnessStage[] {
  return attempt.workers.map((worker) => {
    const { spawn, receipts } = worker.confinement;
    const stage = (receipts as { readonly harnessStage?: HarnessStageEvidence }).harnessStage;
    return { workerIdentity: worker.workerIdentity, ...(stage ? { stage: structuredClone(stage) } : {}),
      asked: spawn.harnessTurnRequested === true };
  });
}

/** Run every injected exerciser in the session, in schema order. */
async function runExercisers(session: ProbeSession, exercisers: ExerciserSet): Promise<RouteExercise> {
  const dimensions: DimensionExercise[] = [];
  for (const dimension of PROBE_DIMENSIONS) {
    if (session.signal.aborted) throw new Error("the GATE-2 run was aborted");
    const exerciser: DimensionExerciser | undefined = exercisers.dimensions[dimension];
    if (!exerciser || exerciser.dimension !== dimension) throw new Error(`no exerciser is injected for the dimension ${dimension}`);
    const result = await exerciser.exercise(session);
    if (result?.dimension !== dimension) throw new Error(`the ${dimension} exerciser reported another dimension`);
    dimensions.push(result);
  }
  const recovery = await exercisers.recoveryMapping.exercise(session);
  const tools = await exercisers.tools.inspect(session);
  return { dimensions, recovery, tools };
}

/**
 * Exercise one route whose required items were all detected present. Returns the
 * exercised report — only after its derived record and launch binding verified through
 * the @afw/schemas verifiers against the launcher's durable issuance — or a failed report.
 */
export async function exerciseRoute(ctx: Phase1Context, route: {
  readonly driver: Phase1DriverId;
  readonly route: string;
  readonly subject: ProbeSubject;
  readonly probeId: string;
}, verification: { readonly issuanceOf: LaunchIssuanceReader; readonly policy: string },
options: Gate2SessionOptions = {}): Promise<SessionResult> {
  const nonce = randomBytes(16).toString("hex");
  // One attempt per route, and with it GATE-2's one ask for the report worker's harness turn.
  const request = requestHarnessTurn({
    probeId: route.probeId, driverId: route.driver, route: route.route, subject: route.subject, revision: ctx.revision,
    nonce, challenge: launchChallengeOf(ctx.revision, route.subject, nonce), controls: [...GATE2_PROBE_CONTROLS],
  });
  const engine = engineBinding({ probeId: route.probeId, revision: ctx.revision, subject: route.subject,
    challenge: request.challenge, controls: request.controls });
  let counter = 0;
  const receiptId = (action: string) => `${route.driver}.${route.route}.${++counter}.${action.replace(/[^A-Za-z0-9._-]+/g, "-")}`;
  const fail = (binding: ReceiptBinding, action: string, reason: string, control?: ProbeReceipt, unverified?: ProbeReport): SessionResult => {
    const redacted = redactPaths(reason, ctx);
    const failedControl = control ?? engineFailure(binding, receiptId(action), action, route.probeId);
    return {
      report: failedReport(route.probeId, ctx.revision, route.subject, failedControl, redacted),
      diagnostics: { reason: redacted, ...(unverified ? { unverified } : {}) },
    };
  };
  if (!ctx.exercisers) return fail(engine, "exerciser-injection", "no GATE-2 exerciser set is injected: the route cannot be exercised");

  let daemon: Phase1Daemon;
  try {
    daemon = await ctx.daemonFactory({ gate: "GATE-2", scope: `probe-${route.driver}-${route.route}` });
  } catch (error) {
    return fail(engine, "probe-daemon", `the probe-scoped production daemon could not be composed: ${messageOf(error)}`);
  }
  try {
    let outcome;
    try {
      outcome = await daemon.probes.openProbeAttempt(request);
    } catch (error) {
      return fail(engine, "open-attempt", `the production side threw while opening the attempt: ${messageOf(error)}`);
    }
    const verdict = verifyProbeAttempt(request, outcome);
    if (!verdict.verified) {
      if (verdict.state === "unsupported") {
        // Detection found every required item present, yet production withholds the
        // attempt: the inputs contradict each other, which is a failure, never `unsupported`.
        return fail(engine, "open-attempt", `the production side withheld the attempt on ${verdict.prerequisites.join(", ")} although ` +
          `detection found every required item present (contradictory inputs): ${verdict.reason}`);
      }
      // An opened handoff that does not verify is never exercised; its leases are still released.
      if (outcome?.opened) await outcome.attempt?.lifecycle?.close().catch(() => undefined);
      return fail(engine, "verify-attempt", `the production handoff did not verify: ${verdict.reason}`);
    }
    const attempt = verdict.attempt;
    let session: ProbeSession;
    let exercise: RouteExercise | undefined;
    let failure: SessionResult | undefined;
    try {
      const crossRun = options.crossRunControls ? await options.crossRunControls(attempt) : undefined;
      session = probeSessionFromAttempt(attempt, {
        revision: ctx.revision, liveSpend: ctx.liveSpend, signal: ctx.signal ?? new AbortController().signal,
        daemon: daemon.daemon, ...(crossRun ? { crossRun } : {}), receiptId,
      });
    } catch (error) {
      await attempt.lifecycle.close().catch(() => undefined);
      return fail(engine, "probe-session", `the probe session could not be built from the verified attempt: ${messageOf(error)}`);
    }
    const observer: ReceiptBinding = {
      workerIdentity: session.observer.workerIdentity, grantDigest: session.observer.grantDigest,
      configurationDigest: session.configurationDigest, challenge: session.challenge,
    };
    try {
      exercise = await runExercisers(session, ctx.exercisers);
    } catch (error) {
      failure = fail(observer, "exercise", `an exerciser failed: ${messageOf(error)}`);
    }
    try {
      await attempt.lifecycle.close();
    } catch (error) {
      failure ??= fail(observer, "release-attempt", `the attempt's leases could not be released: ${messageOf(error)}`);
    }
    if (failure) return failure;
    const assembly = assembleExercised({ probeId: route.probeId, revision: ctx.revision, subject: route.subject,
      launch: session.launch, exercise: exercise!, sealed: sealedHarnessStagesOf(attempt) });
    if (!assembly.ok && assembly.prerequisites) {
      // Every stop is a valid prerequisite stop: the route is WITHHELD on exactly those
      // canonical ids (unavailable), never failed — provisioning is not an implementation failure.
      return { report: unavailableReport(route.probeId, ctx.revision, route.subject, assembly.prerequisites),
        prerequisites: assembly.prerequisites, diagnostics: { reason: redactPaths(assembly.reason, ctx) } };
    }
    if (!assembly.ok) return fail(observer, "assemble-report", assembly.reason, assembly.failedControl);
    const report = assembly.report;
    if (carriesMachinePath(canonicalJson(report), ctx)) {
      return fail(observer, "evidence-redaction", "the exercised evidence carries a machine path (reports print <AFW_WORK_ROOT>, never the real path)");
    }
    // Step 4 (plan section 5): derive the record and verify the pair through the
    // @afw/schemas verifiers against the launcher's DURABLE issuance records. Evidence
    // that does not verify is a failure, kept only as a diagnostic.
    try {
      const record = deriveCapabilityRecord(report);
      verifyRouteEvidence({ probeId: report.probeId, revision: report.revision, digest: report.evidenceDigest, subject: report.subject,
        outcome: report.outcome }, ctx.revision, report, record, verification.issuanceOf);
      const subjectProblem = exercisedSubjectError(report.subject, route.driver, route.route, ctx.pins, verification.policy);
      if (subjectProblem) throw new Error(subjectProblem);
    } catch (error) {
      return fail(observer, "evidence-verification", `the exercised evidence did not verify: ${messageOf(error)}`, undefined, report);
    }
    return { report };
  } finally {
    await daemon.daemon.close().catch(() => undefined);
  }
}
