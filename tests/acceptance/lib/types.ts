// Shared types for the five exit-gate acceptance checks (spec section 16; plan
// task T11).
//
// Each gate is a module exporting a stable id and a `run(ctx)` that returns a
// GateResult built from one or more LEGS. A leg is the smallest independently
// reported unit of evidence inside a gate; its outcome is one of:
//
//   - `pass`        — the leg's assertion was established for real (real runtime,
//                     real committed artifacts, real fixtures, real receipts).
//   - `fail`        — the leg's assertion was violated (a genuine defect).
//   - `unsupported` — the leg could not run because a prerequisite is not present
//                     on this host (a missing/unauthenticated/rate-limited real
//                     harness, or the restricted Windows worker execution boundary
//                     not being provisioned). This is an HONEST, distinct outcome:
//                     it is NEVER a pass and NEVER a silent skip, and it always
//                     carries a `reason` (spec section 15.6).
//
// The gate's aggregate outcome is `fail` if any leg failed; else `unsupported` if
// any leg is unsupported; else `pass`. Per spec section 16 a should-be-provisioned
// harness that is missing makes the gate `unsupported`, which is not a pass — so a
// gate never "passes" by papering over a missing live leg.

import { CONFINEMENT_UNIMPLEMENTED_REASON } from "@afw/workflow";

/**
 * The single, exact reason every confined-worker leg is UNSUPPORTED in Phase 0,
 * imported from the runtime so the acceptance suite states the honest deferral in the
 * SAME words the shipping native launcher refuses with. Real OS confinement (a worker
 * launched under a Windows Job Object + a separate low-privilege account with
 * ACL-restricted writable roots and default-deny egress) is NOT IMPLEMENTED: the
 * interface is defined and fail-closed, but the launcher that owns process creation is
 * deferred. No shipping or test code path may launch, or report a pass for, a real
 * confined worker on ANY host — so every confined-worker proof is an honest
 * unsupported-unimplemented carrying this exact reason (core principle "no faked
 * guarantee").
 */
export const CONFINED_WORKER_UNSUPPORTED = CONFINEMENT_UNIMPLEMENTED_REASON;

/** The outcome vocabulary shared by legs and gates. */
export type Outcome = "pass" | "fail" | "unsupported";

/** The five gate ids. */
export type GateId = "G-A" | "G-B" | "G-C" | "G-D" | "G-E";

export const GATE_IDS: readonly GateId[] = ["G-A", "G-B", "G-C", "G-D", "G-E"];

/**
 * The Phase-1 gate ids the acceptance runner assembles (`--only GATE-2`, `--only GATE-3`;
 * plan phase-1-wave-6-7 section 8). GATE-1 is the fixture table (`bun run gate:fixtures`),
 * and `bun run gate` runs all three. The Phase-1 registry (`run.ts`) holds exactly one
 * module per id; each module refuses a composition the trusted wiring did not mint.
 */
export type Phase1AcceptanceId = "GATE-2" | "GATE-3";

export const PHASE1_ACCEPTANCE_IDS: readonly Phase1AcceptanceId[] = ["GATE-2", "GATE-3"];

/** One independently reported unit of evidence inside a gate. */
export interface Leg {
  /** A short, stable leg name. */
  readonly name: string;
  /** The leg's outcome. */
  readonly outcome: Outcome;
  /** A one-line human detail of what was established (or attempted). */
  readonly detail: string;
  /** Why the leg is unsupported; REQUIRED when `outcome` is `unsupported`. */
  readonly reason?: string;
}

/** The result of running one gate. */
export interface GateResult {
  /** The gate id (G-A..G-E). */
  readonly id: GateId;
  /** A short gate title. */
  readonly title: string;
  /** The aggregate outcome over the gate's legs. */
  readonly outcome: Outcome;
  /** Evidence level; the acceptance runner records `local-verified` (spec 13). */
  readonly evidenceLevel: "local-verified";
  /** The gate's legs, in the order they were evaluated. */
  readonly legs: Leg[];
  /** A one-line reason, present when the gate is `unsupported` or `fail`. */
  readonly reason?: string;
}

/** A gate module: a stable id plus its runnable check. */
export interface GateModule {
  readonly id: GateId;
  readonly title: string;
  run(ctx: GateContext): Promise<GateResult>;
}

/** The context every gate receives. */
export interface GateContext {
  /** The resolved external work root (physical absolute path, off the system drive). */
  readonly workRoot: string;
  /** The resolved repository root (physical absolute path). */
  readonly repoRoot: string;
  /** The capability-probe result (boundary + real-harness presence). */
  readonly probe: ProbeResult;
  /**
   * Whether the operator explicitly opted into spending a little real-model quota
   * (`AFW_ACCEPTANCE_LIVE_MODELS=1`). A paid, restricted model leg runs ONLY when this is true
   * AND the restricted worker execution boundary is established; otherwise the live
   * leg is recorded `unsupported` (never a faked pass, never a weakened assertion).
   */
  readonly liveModels: boolean;
}

/** A real-harness presence/version probe. */
export interface HarnessProbe {
  /** The harness command name (`claude`, `opencode`, `codex`). */
  readonly name: string;
  /** Whether the binary resolves on PATH. */
  readonly present: boolean;
  /** The resolved binary path, when present. */
  readonly path?: string;
  /** The reported version string, when the binary responded to `--version`. */
  readonly version?: string;
  /** Whether `--version` was answered (a present but unresponsive binary is false). */
  readonly responded: boolean;
}

/**
 * The capability-probe result consumed by the restricted gates (G-B read-only,
 * G-C, G-D) before they run. In Phase 0 the probe records the worker execution
 * boundary as UNPROVISIONED / unsupported-unimplemented (fail-closed) — real OS
 * confinement does not exist to be observed or applied — and verifies ONLY the denial
 * POLICY offline (a labeled policy check, never proof of OS enforcement). The
 * capability records stay `untested`. No restricted worker is launched on any host.
 */
export interface ProbeResult {
  /** The worker execution boundary status (offline policy check + the honest deferral). */
  readonly boundary: BoundaryStatus;
  /** Real-harness presence/version for the two gated harnesses. */
  readonly harness: {
    readonly claude: HarnessProbe;
    readonly opencode: HarnessProbe;
  };
  /** The directory the filled capability records were written under (work root). */
  readonly recordsDir: string;
}

/**
 * The worker execution boundary status (spec section 9.6).
 *
 * In Phase 0 there is NO enforceable boundary and no provisioned/observed path: real
 * OS confinement is unimplemented and unconditionally fail-closed, so a confined
 * worker is never launched — the confined-worker gate legs are UNCONDITIONALLY an
 * honest unsupported-unimplemented (`CONFINED_WORKER_UNSUPPORTED`). This status
 * therefore records ONLY what IS genuinely provable offline: the denial POLICY (the
 * decision logic the future real boundary would enforce) verified through the two
 * required policy probes — a LABELED policy/adapter check, never OS enforcement.
 */
export interface BoundaryStatus {
  /**
   * Whether the denial POLICY was verified offline through the two required policy
   * probes — a controlled out-of-worktree write and a prohibited egress, each denied
   * with a receipt. This is a LABELED policy check that proves the decision logic is
   * coherent offline; it is NOT a substitute for, and never a claim of, OS enforcement.
   */
  readonly policyVerified: boolean;
  /** The honest deferral reason: real OS confinement is unimplemented in Phase 0. */
  readonly reason: string;
  /** The executor (out-of-worktree write denied) policy receipt digest, when probed. */
  readonly executorReceiptDigest?: string;
  /** The egress (prohibited network call denied) policy receipt digest, when probed. */
  readonly egressReceiptDigest?: string;
}

/**
 * An honest unsupported-unimplemented leg for a confined-worker proof. Every
 * confined-worker leg across the five gates reuses this so the deferral is stated in
 * the SAME exact words (`CONFINED_WORKER_UNSUPPORTED`) wherever it surfaces — a real
 * restricted/confined worker is never launched or passed on ANY host (core principle
 * "no faked guarantee"). `detail` names what the leg WOULD prove and points at the
 * offline policy/adapter check that stands in its place.
 */
export function confinedWorkerUnsupported(name: string, detail: string): Leg {
  return unsupported(name, detail, CONFINED_WORKER_UNSUPPORTED);
}

/** The aggregate outcome over a set of legs (fail > unsupported > pass). */
export function aggregate(legs: readonly Leg[]): Outcome {
  if (legs.some((l) => l.outcome === "fail")) return "fail";
  if (legs.some((l) => l.outcome === "unsupported")) return "unsupported";
  return "pass";
}

/** A one-line reason summarizing the aggregate (for a `fail`/`unsupported` gate). */
export function aggregateReason(legs: readonly Leg[]): string | undefined {
  const failed = legs.filter((l) => l.outcome === "fail");
  if (failed.length > 0) {
    return `failed leg(s): ${failed.map((l) => `${l.name} (${l.reason ?? l.detail})`).join("; ")}`;
  }
  const unsupported = legs.filter((l) => l.outcome === "unsupported");
  if (unsupported.length > 0) {
    return `unsupported leg(s): ${unsupported.map((l) => `${l.name} (${l.reason ?? "unsupported"})`).join("; ")}`;
  }
  return undefined;
}

/** Build a GateResult from its legs, computing the aggregate and reason. */
export function gateResult(id: GateId, title: string, legs: Leg[]): GateResult {
  const outcome = aggregate(legs);
  const reason = aggregateReason(legs);
  return {
    id,
    title,
    outcome,
    evidenceLevel: "local-verified",
    legs,
    ...(reason ? { reason } : {}),
  };
}

/** A convenience constructor for a passing leg. */
export function pass(name: string, detail: string): Leg {
  return { name, outcome: "pass", detail };
}

/** A convenience constructor for a failing leg. */
export function fail(name: string, detail: string, reason?: string): Leg {
  return { name, outcome: "fail", detail, ...(reason ? { reason } : { reason: detail }) };
}

/** A convenience constructor for an honestly-unsupported leg (reason required). */
export function unsupported(name: string, detail: string, reason: string): Leg {
  return { name, outcome: "unsupported", detail, reason };
}
