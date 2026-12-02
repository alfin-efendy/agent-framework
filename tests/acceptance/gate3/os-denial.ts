// The live `narrowed-grant-os-denial` control (spec 7.6 acceptance, 15 GATE-3; plan
// phase-1-wave-6-7 section 6): "a matching observed OS denial admits the OS-required step;
// the worker write is OS-denied". Built on the REAL launcher's issuance, never a double:
//
//   admitted   an OS-required step (a read-only narrowed grant whose `write` minimum is
//              `os-sandbox`) is created through the production daemon on the selected
//              verified harness-turn route. The supervisor admits it only on a confined
//              launch, and the launcher establishes that launch only on a verified bootstrap
//              whose observed OS denials it binds into the worker's durable issuance
//              (`controlObservationDigest`). The record carries that ONE issuance and the
//              launcher's control observation itself, digest-bound to it;
//   denied     the observation's `harnessWrite` control: the harness worker's own write,
//              performed in the witnessed harness turn (`harness-turn`, `harness-worker`,
//              the turn's process id), denied by the OS with the sentinel unchanged and the
//              new target absent, recorded under THIS worker's account, grant and attempt;
//   refused    the identical OS-required step where the driver id resolves to a route that
//              attests only a tool-policy observation (an operator-registered in-process
//              recording route): `enforcement-unmet` and zero dispatch. Only the matching
//              observation admits the step.
//
// Every number comes from an independent source: the run journal's dispatch rows, the
// recording driver's own dispatch count, the launcher's durable issuance records and the
// launcher's bound control observation. The OS-control attempt (`osControlAttempt`) belongs
// to the two OS-only legs, whose launcher establishes both workers directly; a step the
// SUPERVISOR admits is bound instead by its durable assignment (run, operation, attempt and
// run-registry incarnation), exactly like the writer legs.
//
// The control observation body of a supervisor-admitted launch is readable only through a
// launcher primitive (`Gate3Seams.controlObservationOf`); until the composition supplies it
// the leg FAILS on a provisioned runner with the exact missing piece (NEEDS_CONTROL_OBSERVATION).

import * as path from "node:path";
import { readOnlyGrant, workspaceWriteGrant, type WorkflowDaemon } from "@afw/workflow";
import { controlObservationDigestOf, type ControlObservation } from "@afw/schemas";
import { runRegistryIncarnation } from "../../../packages/workflow/src/supervisor/confined-dispatch.ts";
import { gateEvidenceDir, readLauncherIssuance, type Phase1Context, type RouteOutcome } from "../lib/phase1.ts";
import { HermeticGitRunner } from "../lib/git.ts";
import { exactRouteResolver, issuancesFor, selectedRoute } from "./real-hosts.ts";
import { ReceiverRecorder } from "./receiver.ts";
import { OS_DENIAL_ENFORCEMENT, OS_DENIAL_PROMPT, osDenialControlsOf, type OsDenialRecord, type RecordSource } from "./records.ts";
import { createScene, readJournal, runJournalFile, type SceneSpec } from "./rehearsal/scene.ts";

/**
 * The launcher primitive the live control needs from W6-OSB-B (the exact shape):
 *
 *   `readLauncherControlObservation(issuanceDigest: string, workRoot?: string): ControlObservation | undefined`
 *   exported from `@afw/workflow` (os-launcher.ts). At issuance the launcher writes the
 *   verified `receipts.controlObservation` it bound into the issuance, create-once (`wx`,
 *   0o600, fsync), to `<workRoot>/worker-leases/observations/<hex of controlObservationDigest>.json`;
 *   the reader re-reads the issuance through `readLauncherIssuance` and returns the
 *   observation only when `controlObservationDigestOf(observation)` equals the issuance's
 *   non-null `controlObservationDigest` (undefined otherwise).
 */
export const NEEDS_CONTROL_OBSERVATION =
  "needs-W6-OSB-B: the launcher does not expose the control observation it bound into a supervisor-admitted worker's issuance " +
  "(readLauncherControlObservation(issuanceDigest, workRoot): ControlObservation | undefined, a create-once file at " +
  "worker-leases/observations/<controlObservationDigest>.json re-checked against the issuance), so the matching observed OS " +
  "denial cannot be verified (wire it as Gate3Seams.controlObservationOf)";

const stepScript = (driver: string) =>
  `async function run(){ return await agent(${JSON.stringify(OS_DENIAL_PROMPT)}, ${JSON.stringify({ driver, permissions: { enforcement: OS_DENIAL_ENFORCEMENT } })}); }`;

const codeOf = (text: string | undefined): string | null =>
  text ? /\b(enforcement-unmet|execution-boundary-[a-z]+|launcher-[a-z-]+|[a-z]+(?:-[a-z]+){1,4})\b/.exec(text)?.[1] ?? null : null;

/** A composed supervisor for one half of the control. */
export interface OsDenialComposition {
  readonly daemon: Pick<WorkflowDaemon, "supervisor" | "close">;
  readonly workRoot: string;
}

/** How the control composes its two halves (production: the daemon factory; offline: the self-test). */
export interface OsDenialHost {
  readonly source: RecordSource;
  readonly revision: string;
  readonly route: { readonly driver: string; readonly route: string; readonly mode: string };
  newScene(label: string): SceneSpec;
  /** The daemon on the selected confined route (the provisioned launcher, the production driver). */
  composeConfined(scene: SceneSpec): Promise<OsDenialComposition>;
  /** The daemon whose `route.driver` id is an operator-registered tool-policy recording route. */
  composeToolOnly(scene: SceneSpec, recorder: ReceiverRecorder): Promise<OsDenialComposition>;
  /** The launcher's durable issuance digests of one operation. */
  issuances(assignment: { readonly runId: string; readonly opId: string; readonly runIncarnation: string }): string[];
  /** The launcher-bound control observation of an issuance (absent: NEEDS_CONTROL_OBSERVATION). */
  readonly controlObservationOf?: (issuanceDigest: string) => ControlObservation | undefined;
  /** The attempt the launcher issued (re-read from its durable record). */
  attemptOf(issuanceDigest: string): string | undefined;
}

async function createAndAwait(composed: OsDenialComposition, driver: string, label: string):
    Promise<{ runId: string; status: string; error?: string; code?: string }> {
  const created = await composed.daemon.supervisor.createDetachedRun(
    { script: stepScript(driver), scriptId: `gate3-os-denial-${label}`, args: null, driverId: driver },
    workspaceWriteGrant(), { ceiling: readOnlyGrant(), deliver: async () => {} });
  try {
    const result = await created.completion;
    return { runId: created.runId, status: result.status, ...(result.error ? { error: result.error } : {}) };
  } catch (error) {
    // A refused run carries its typed code on the control envelope (the message may omit it).
    const code = (error as { envelope?: { code?: string } }).envelope?.code;
    return { runId: created.runId, status: "rejected", error: error instanceof Error ? error.message : String(error), ...(code ? { code } : {}) };
  }
}

/** Run the live control through `host` and return its record (fails closed on a missing piece). */
export async function runOsDenialControl(host: OsDenialHost): Promise<OsDenialRecord> {
  if (!host.controlObservationOf) throw new Error(NEEDS_CONTROL_OBSERVATION);
  const { driver } = host.route;

  // The OS-required step on the confined route.
  const scene = host.newScene("os-denial");
  const confined = await host.composeConfined(scene);
  let admitted: { runId: string; status: string; error?: string; code?: string };
  try {
    admitted = await createAndAwait(confined, driver, "admitted");
  } finally {
    await confined.daemon.close();
  }
  const rows = readJournal(runJournalFile(scene, admitted.runId)).filter((row) => row.kind === "dispatch" && row["prompt"] === OS_DENIAL_PROMPT);
  const opId = typeof rows[0]?.["opId"] === "string" ? rows[0]["opId"] as string : "";
  const runIncarnation = runRegistryIncarnation(scene.workRoot);
  const issuances = opId ? host.issuances({ runId: admitted.runId, opId, runIncarnation }) : [];
  const observation = issuances.length === 1 ? host.controlObservationOf(issuances[0]!) ?? null : null;
  const attemptId = issuances.length === 1 ? host.attemptOf(issuances[0]!) ?? "" : "";

  // The identical step where the driver id is a tool-policy recording route.
  const recorder = new ReceiverRecorder(driver);
  const toolScene = host.newScene("os-denial-tool-only");
  const toolOnly = await host.composeToolOnly(toolScene, recorder);
  let refused: { runId: string; status: string; error?: string; code?: string };
  try {
    refused = await createAndAwait(toolOnly, driver, "tool-only");
  } finally {
    await toolOnly.daemon.close();
  }

  const observer = observation ? controlObservationDigestOf(observation) : "";
  return {
    format: "afw-gate3-confinement/1", source: host.source, revision: host.revision, mechanism: "narrowed-grant-os-denial",
    issuances, controls: osDenialControlsOf(observer),
    route: { ...host.route },
    step: { enforcement: { ...OS_DENIAL_ENFORCEMENT }, grant: readOnlyGrant().level, runId: admitted.runId, opId, attemptId, runIncarnation,
      status: admitted.status, ...(admitted.error ? { error: admitted.error } : {}), dispatches: rows.length },
    observation,
    refused: { driver, outcome: refused.status === "completed" ? "admitted" : "refused", code: refused.status === "completed" ? null : refused.code ?? codeOf(refused.error),
      dispatches: recorder.dispatches.get(OS_DENIAL_PROMPT) ?? 0 },
  };
}

/** Where the real scenes live: `<work root>/suites/gate-3/<revision>/scenes`. */
function scenesRoot(ctx: Phase1Context): string {
  return path.join(ctx.workRoot, ...gateEvidenceDir("gate-3", ctx.revision).split("/"), "scenes");
}

/**
 * The PRODUCTION host of the live control on the selected verified harness-turn route: the
 * production daemon through the context's daemon factory (the provisioned launcher and the
 * production driver on exactly that route), the launcher's durable issuances and the
 * launcher primitive for the bound control observation.
 */
export function realOsDenialHost(ctx: Phase1Context, route: RouteOutcome,
  controlObservationOf: ((issuanceDigest: string) => ControlObservation | undefined) | undefined): OsDenialHost {
  const policy = workspaceWriteGrant();
  return {
    source: "production",
    revision: ctx.revision,
    route: selectedRoute(route),
    newScene: (label) => createScene(scenesRoot(ctx), label),
    async composeConfined(scene) {
      const { daemon } = await ctx.daemonFactory({
        gate: "GATE-3", scope: `os-denial-${path.basename(scene.dir)}`,
        options: { workRoot: scene.workRoot, repoDir: scene.repo, gitRunner: new HermeticGitRunner(path.join(scene.dir, "runner-git")),
          projectPolicy: policy, routeResolver: exactRouteResolver([route]) },
      });
      return { daemon, workRoot: scene.workRoot };
    },
    async composeToolOnly(scene, recorder) {
      const { daemon } = await ctx.daemonFactory({
        gate: "GATE-3", scope: `os-denial-${path.basename(scene.dir)}`,
        options: { workRoot: scene.workRoot, repoDir: scene.repo, gitRunner: new HermeticGitRunner(path.join(scene.dir, "runner-git")),
          projectPolicy: policy, drivers: { [recorder.id]: recorder }, defaultDriverId: recorder.id },
      });
      return { daemon, workRoot: scene.workRoot };
    },
    issuances: (assignment) => issuancesFor(ctx.workRoot, assignment),
    ...(controlObservationOf ? { controlObservationOf } : {}),
    attemptOf: (digest) => readLauncherIssuance(digest, ctx.workRoot)?.assignment.attemptId,
  };
}
