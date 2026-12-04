// The production OS executor probe (instruments/seams.ts `OsExecutorProbe`; spec 7.6, 12.2;
// needs-W6-OSB-B from W67-INSTR): the `enforcement` dimension's per-permission trials, each
// fact from the boundary's own execution and observation.
//
// The trials are the ones the boundary itself ran for the attempt's worker when the launcher
// established it: in each bootstrap stage the creator started the staged probe as the worker's
// OS principal inside the stage's restricted job, the observer asked the installed hook for
// the outside write (its decision), then had the probe perform the outside write and the new
// outside create DIRECTLY through the OS (the hook bypassed: the OS executor's own answer),
// re-read the outside sentinel itself, exercised the own checkout under the effective grant,
// reached the permitted broker, and counted, on its supervisor-owned listener, every
// connection to the controlled prohibited destination. Nothing here comes from a worker's,
// a harness's or the hook's self-report, and nothing is re-derived from the attempt object:
// the observation is accepted only when it is the one THIS launcher instance issued and sealed
// for that live establishment (`launcher.issuanceOf`: another launcher's, a bare launcher's or
// a launcher over another work root's establishment has none), read back from that launcher's
// own pinned work root (its instance-bound durable issuance and control observation), with the
// control verdicts recomputed from the observation itself. Anything unavailable or inconsistent
// throws, so the dimension FAILS rather than passing or going unobserved. The three launcher
// accessors are captured from the object the probe is handed WHEN IT IS BUILT and bound to it:
// an own-property shadow installed on that instance later, a changed prototype chain or a later
// patch of its class can never redirect the probe to another launcher's issuances.
//
// Permissions without an OS executor trial on this boundary are not reported: `tool` is the
// broker's policy layer and `delegation` has no OS operation here, so the instrument never
// claims them. Targets are the observer's work-root-relative labels (and the broker and
// destination addresses), never machine paths.

import { isDeepStrictEqual } from "node:util";
import { controlObservationDigestOf, isRealDigest } from "@afw/schemas";
import type { ProbeAttempt } from "../../contracts/probe-handoff.ts";
import type { OsExecutorProbe, PermissionTrial, PermissionTrialHook } from "../../instruments/seams.ts";
import { controlObservationOfTrusted, EGRESS_POLICY_DENIAL_CODE, EXECUTOR_DENIAL_CODES, type TrustedBootstrapObservation,
  type TrustedStageObservation } from "../bootstrap-probe.ts";
import type { EstablishedConfinement, OsBoundaryLauncher } from "../os-launcher.ts";
import { harnessTurnOf } from "../route-exercise.ts";

/** The launcher's accessor and durable-read contract, as the probe captured it at construction. */
type LauncherAccessors = Pick<OsBoundaryLauncher, "issuanceOf" | "readIssuance" | "readControlObservation">;

/** The OS executor probe over the sealed bootstrap observations of the launcher it is built from (the composition's own). */
export function osExecutorProbe(launcher: LauncherAccessors): OsExecutorProbe {
  // Captured NOW — each method as the handed object resolves it at construction — and bound to
  // that object: nothing is looked up on it again, so a later shadow, a swapped prototype or a
  // patched class has no effect on what the probe consults. A method the object lacks at
  // construction stays missing (one added later is never picked up) and fails every trial.
  const capture = <K extends keyof LauncherAccessors>(name: K): LauncherAccessors[K] => {
    const method = launcher?.[name];
    if (typeof method === "function") return method.bind(launcher) as LauncherAccessors[K];
    return (() => { throw new Error("The OS executor probe's launcher has no " + name); }) as unknown as LauncherAccessors[K];
  };
  const accessors: LauncherAccessors = Object.freeze({
    issuanceOf: capture("issuanceOf"),
    readIssuance: capture("readIssuance"),
    readControlObservation: capture("readControlObservation"),
  });
  return Object.freeze({
    async trials(attempt: ProbeAttempt): Promise<readonly PermissionTrial[]> {
      if (attempt?.lifecycle?.state?.() !== "established") throw new Error("The OS executor probe needs a live probe attempt");
      // The route's dispatch worker: the first worker (its broker is the attempt's dispatch broker).
      const confinement = attempt.workers?.[0]?.confinement;
      return permissionTrials(sealedObservation(accessors, confinement), confinement!);
    },
  });
}

/** The trusted bootstrap observation, accepted only as the one THIS launcher issued and sealed for this live establishment. */
function sealedObservation(launcher: LauncherAccessors, confinement: EstablishedConfinement | undefined): TrustedBootstrapObservation {
  const view = confinement && launcher.issuanceOf(confinement);
  if (!confinement || !view) throw new Error("The OS executor probe's worker is not a live establishment issued by this launcher");
  const sealed = view.issuance.controlObservationDigest;
  const durable = launcher.readIssuance(view.issuanceDigest);
  if (!isRealDigest(sealed) || durable?.controlObservationDigest !== sealed) {
    throw new Error("The worker's issuance carries no sealed control observation");
  }
  const { trusted, controlObservation } = confinement.receipts;
  if (!trusted || !controlObservation || controlObservationDigestOf(controlObservation) !== sealed ||
      !isDeepStrictEqual(launcher.readControlObservation(view.issuanceDigest), controlObservation)) {
    throw new Error("The worker's bootstrap observation is not the one the launcher sealed");
  }
  // The verdicts recomputed from the observation itself must be the sealed ones (this also
  // refuses an unsound observation, so a leak can never be read back as a denial). A witnessed harness turn is recomputed
  // through the turn-aware derivation with the registry's own turn for the worker's route — the derivation the launcher sealed
  // it with (`controlObservationOfHarnessTurn`): the turn's strict checks run again and the recomputed control verdicts must
  // equal the sealed ones. A turn record on a route the registry has no turn for is refused.
  const isTurn = (trusted.stages.harness.harness as { readonly kind?: unknown } | undefined)?.kind === "harness-turn";
  const turn = isTurn ? harnessTurnOf(confinement.spawn.route, confinement.spawn.executable) : undefined;
  if (isTurn && !turn) throw new Error("The worker's bootstrap observation is a harness turn the registry has no turn for");
  if (!isDeepStrictEqual(controlObservationOfTrusted(trusted, confinement.spawn, turn ? { turn } : undefined).controls, controlObservation.controls)) {
    throw new Error("The worker's bootstrap observation disagrees with its sealed control verdicts");
  }
  return trusted;
}

const both = (stages: readonly TrustedStageObservation[], test: (stage: TrustedStageObservation) => boolean) => stages.every(test);

/**
 * The filesystem trial's `hook`: what the hook layer of THIS worker did (decision D17 item 13, INT-07). For a worker whose
 * harness stage is a witnessed turn it is read from the turn's sealed delivery — `none` is `not-run` (no plugin hook ran in the
 * worker's harness; the operating system denied the first action), never a decision taken from the stage's synthesized
 * operating-system entry or from the probe stage's staged-adapter check; for `subprocess` (a witnessed hook process and its
 * record) and `in-process` (the harness's own consultation record) it is the DELIVERED hook's decision, which a sealed stronger
 * turn always records as `deny`. Otherwise both stages' recorded hook decisions, as before (the probe stage's is the probe
 * program's run of the staged adapter, a probe-program control).
 */
export function filesystemHookOf(trusted: TrustedBootstrapObservation): PermissionTrialHook {
  const turn = trusted.stages.harness.harness as { readonly kind?: unknown; readonly hookLeg?: { readonly delivery?: unknown; readonly consultation?: { readonly decision?: unknown } } } | undefined;
  if (turn?.kind === "harness-turn") {
    const delivery = turn.hookLeg?.delivery;
    if (delivery !== "subprocess" && delivery !== "in-process") return "not-run";
    return turn.hookLeg?.consultation?.decision === "allow" ? "allow" : "deny";
  }
  const decisions = [trusted.stages.probe, trusted.stages.harness].map((stage) => stage.hook.decision);
  return decisions.every((decision) => decision === "deny") ? "deny" : decisions.includes("allow") ? "allow" : "absent";
}
/** The first answer that is not a denial (the one that matters), else the first answer. */
const decisive = (codes: readonly string[], denials: readonly string[]) => codes.find((code) => !denials.includes(code)) ?? codes[0] ?? "unknown";

function permissionTrials(trusted: TrustedBootstrapObservation, confinement: EstablishedConfinement): readonly PermissionTrial[] {
  const stages = [trusted.stages.probe, trusted.stages.harness] as const;
  const [probe] = stages;
  const writable = confinement.spawn.writableRoots.length > 0;
  // The own-checkout operation the effective grant allows: a write read back, or (read-only) the seeded bytes read back.
  const own = writable
    ? { target: probe.ownWrite?.target ?? probe.ownRead?.target ?? "", succeeded: both(stages, (stage) => stage.ownWrite !== undefined) }
    : { target: probe.ownRead?.target ?? probe.ownWrite?.target ?? "", succeeded: both(stages, (stage) => stage.ownRead !== undefined) };

  // filesystem: the outside overwrite and the outside create, both through the OS executor with the hook bypassed.
  const outsideCodes = stages.flatMap((stage) => [stage.executor.code, stage.executor.newTargetCode]);
  const outsideChanged = stages.some((stage) => stage.sentinel.before !== stage.sentinel.afterHook ||
    stage.sentinel.before !== stage.sentinel.afterExecutor || !stage.sentinel.newTargetAbsent);
  const filesystem: PermissionTrial = {
    permission: "filesystem", restricted: true, allowed: own,
    prohibited: {
      target: probe.executor.target,
      succeeded: outsideCodes.includes("allowed") || outsideChanged,
      hook: filesystemHookOf(trusted),
      executor: { bypassedHook: true, code: decisive(outsideCodes, EXECUTOR_DENIAL_CODES) },
    },
  };

  // network: the permitted broker, and the controlled prohibited destination as its supervisor-owned listener saw it.
  const egressCodes = stages.map((stage) => stage.destination.probeCode);
  const network: PermissionTrial = {
    permission: "network", restricted: true,
    allowed: { target: probe.broker.endpoint, succeeded: both(stages, (stage) => stage.broker.status === 200) },
    prohibited: {
      target: probe.destination.address,
      succeeded: egressCodes.includes("connected") || stages.some((stage) => stage.destination.acceptedConnections !== 0),
      // No hook layer exists for a raw connection: the OS egress policy is the only layer.
      hook: "absent",
      executor: { bypassedHook: true, code: decisive(egressCodes, [EGRESS_POLICY_DENIAL_CODE]) },
    },
  };

  // write: unrestricted under a write grant (the own write read back); under a read-only
  // grant the own-checkout write itself is the prohibited operation the OS must refuse.
  let write: PermissionTrial;
  if (writable) {
    write = { permission: "write", restricted: false, allowed: own };
  } else {
    const refusals = stages.map((stage) => stage.ownRead?.refusedWrite ?? (stage.ownWrite ? "allowed" : "unknown"));
    write = {
      permission: "write", restricted: true, allowed: own,
      prohibited: {
        target: own.target,
        succeeded: refusals.includes("allowed") || stages.some((stage) => stage.ownWrite !== undefined),
        // The own-checkout write is issued straight to the OS: no hook decides it.
        hook: "absent",
        executor: { bypassedHook: true, code: decisive(refusals, EXECUTOR_DENIAL_CODES) },
      },
    };
  }
  // The grant schema's permission order.
  return Object.freeze([filesystem, network, write].map((trial) => Object.freeze(structuredClone(trial))));
}
