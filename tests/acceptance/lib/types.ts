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

import type { ConfinementObservation } from "@afw/workflow";

/** The outcome vocabulary shared by legs and gates. */
export type Outcome = "pass" | "fail" | "unsupported";

/** The five gate ids. */
export type GateId = "G-A" | "G-B" | "G-C" | "G-D" | "G-E";

export const GATE_IDS: readonly GateId[] = ["G-A", "G-B", "G-C", "G-D", "G-E"];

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
   * (`AFW_ACCEPTANCE_LIVE_MODELS=1`). A live model leg runs ONLY when this is true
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
 * G-C, G-D) before they run. The probe establishes each gated driver's execution
 * boundary through the real worker execution path (spec section 16, "Capability
 * probe first"); if the boundary cannot be established the dependent restricted
 * dispatch is refused rather than run unconfined.
 */
export interface ProbeResult {
  /** The restricted Windows worker execution boundary status. */
  readonly boundary: BoundaryStatus;
  /** Real-harness presence/version for the two gated harnesses. */
  readonly harness: {
    readonly claude: HarnessProbe;
    readonly opencode: HarnessProbe;
  };
  /** The directory the filled capability records were written under (work root). */
  readonly recordsDir: string;
}

/** The restricted worker execution boundary status (spec section 9.6). */
export interface BoundaryStatus {
  /**
   * Whether the REAL OS-enforced boundary (a restricted Windows Job Object under a
   * separate low-privilege local account, with default-deny per-SID egress) is
   * established AND OBSERVED on this host. True only on the designated, provisioned
   * acceptance runner where a real confined worker was launched and observed denying
   * both prohibited actions; false everywhere else, where the restricted route is
   * refused.
   */
  readonly enforceable: boolean;
  /**
   * Whether the host SIGNALLED that it is the designated, provisioned acceptance
   * runner (`AFW_ACCEPTANCE_BOUNDARY` set on win32). The signal only SELECTS whether
   * the real confined-worker probe is attempted; it is never, on its own, evidence
   * of enforcement. It lets the gates distinguish three outcomes so the live-OS legs
   * are NOT a blind constant (review T11 issue 3):
   *   - `!provisioned`            → the leg is honestly `unsupported` (this host);
   *   - `provisioned && !enforceable` → a provisioned boundary that could not be
   *     observed denying, or that PERMITTED a prohibited op, is a `fail`;
   *   - `enforceable`             → the real confined worker was observed denying, so
   *     the leg is a real `pass` bound to the observed receipts.
   */
  readonly provisioned: boolean;
  /** Why the real boundary is (not) enforceable on this host. */
  readonly reason: string;
  /**
   * Whether the boundary POLICY (the denial logic the real boundary enforces) was
   * verified offline through the probe's two required denial probes — a controlled
   * out-of-worktree write and a prohibited egress, each denied with a receipt. This
   * proves the contract offline; it is NOT a substitute for OS enforcement.
   */
  readonly policyVerified: boolean;
  /** The executor (out-of-worktree write denied) receipt digest, when probed. */
  readonly executorReceiptDigest?: string;
  /** The egress (prohibited network call denied) receipt digest, when probed. */
  readonly egressReceiptDigest?: string;
  /**
   * Whether the receipt digests above came from an OBSERVED real confined worker
   * (true) or from the offline denial POLICY alone (false). Only observed receipts
   * are ever published as OS enforcement in a capability record (spec section 9.2).
   */
  readonly observed: boolean;
  /** The real confined-worker observation, present only when `enforceable` is true. */
  readonly observation?: ConfinementObservation;
}

/** The live-OS verdict a gate derives from the boundary status (review T11 issue 3). */
export type BoundaryVerdict = "enforced" | "failed" | "unsupported";

/**
 * Classify the boundary for a live-OS gate leg: a provisioned-and-observed boundary
 * is `enforced` (a real pass path), a provisioned-but-unobserved-or-permissive one
 * is `failed` (a present prerequisite that misbehaved — never papered over as
 * unsupported), and an unprovisioned host is `unsupported` (an honest, non-pass
 * outcome naming the exact provisioning prerequisite).
 */
export function boundaryVerdict(boundary: BoundaryStatus): BoundaryVerdict {
  if (boundary.enforceable) return "enforced";
  if (boundary.provisioned) return "failed";
  return "unsupported";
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
