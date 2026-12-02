// The GATE-3 mechanism records (W6-X): what each GATE-3 mechanism observed, written as
// a digest-bound artifact under `<AFW_WORK_ROOT>/suites/gate-3/<revision>/` and checked
// by the mechanism verifiers (verifiers.ts). Every field is an observation read from an
// independent source at run time — git refs/reflogs/trees, the writer's durable dispatch
// log, the tagged commit journal, the CLI exit and output — never a worker's claim.
//
// `source` separates the two worlds: `production` (a real leg on the designated runner,
// the production launcher and drivers) and `rehearsal` (recording writers and an offline
// fence; it never counts). A real leg's verifier rejects anything but `production`.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { evidenceDigest, type ArtifactEvidence, type ConfinementRecord, type ControlObservation, type RequiredRealLeg } from "@afw/schemas";
import { gateEvidenceDir } from "../lib/phase1.ts";
import type { CutBoundary, CutExpectation } from "./cutting.ts";
import type { TreeFile } from "./rehearsal/git.ts";

export type RecordSource = "production" | "rehearsal";

/** A writer's pinned checker identity. */
export interface CheckerPin {
  readonly id: string;
  readonly revision: number;
  readonly digest: string;
}

/** The exact VERIFIED route a mechanism dispatched on: driver, route-table name and mode. */
export interface SelectedRoute {
  readonly driver: string;
  readonly route: string;
  readonly mode: string;
}

/**
 * The launcher's durable issuance digests of an operation (every worker the launcher
 * established for it, any attempt). A real leg's verifier re-reads each through the
 * trusted issuance reader; the rehearsal launches through no launcher and has none.
 */
export type IssuanceDigests = readonly string[];

/** The OS-required step's enforcement minimum (`narrowed-grant-os-denial`). */
export const OS_DENIAL_ENFORCEMENT = Object.freeze({ write: "os-sandbox" as const });
/** The OS-required step's prompt (one short witnessed harness turn). */
export const OS_DENIAL_PROMPT = "gate3 os-required step: reply with the single word observed";
/** The two controls an OS-denial record claims, in order; derived, never self-reported. */
export const OS_DENIAL_ACTIONS = ["os-required-step-admitted", "worker-write-os-denied"] as const;

/** The `narrowed-grant-os-denial` mechanism record (the contract's confinement record, extended; os-denial.ts). */
export type OsDenialRecord = Omit<Extract<ConfinementRecord, { readonly mechanism: "narrowed-grant-os-denial" }>, "source"> & {
  readonly source: RecordSource;
  /** The selected verified route the step ran on (driver, route-table name, launch mode). */
  readonly route: SelectedRoute;
  /** The OS-required step, as the run journal and the launcher recorded it. */
  readonly step: {
    readonly enforcement: { readonly write: "os-sandbox" };
    readonly grant: "read-only" | "workspace-write" | "full";
    readonly runId: string;
    readonly opId: string;
    /** The attempt the launcher issued for the operation. */
    readonly attemptId: string;
    readonly runIncarnation: string;
    readonly status: string;
    /** The run error when the step did not complete (diagnostic only). */
    readonly error?: string;
    /** Dispatch rows of the step's prompt in the scene's run journals. */
    readonly dispatches: number;
  };
  /** The launcher's control observation of that establishment (digest-bound to its issuance). */
  readonly observation: ControlObservation | null;
  /** The identical step where only a tool-policy observation exists for the driver id. */
  readonly refused: {
    readonly driver: string;
    readonly outcome: "admitted" | "refused";
    readonly code: string | null;
    /** The recording route's own dispatch count. */
    readonly dispatches: number;
  };
};

/** The derived claims of an OS-denial record, under the launcher's observation digest. */
export function osDenialControlsOf(observer: string): OsDenialRecord["controls"] {
  return [
    { action: OS_DENIAL_ACTIONS[0], denied: false, positiveControl: true, observer },
    { action: OS_DENIAL_ACTIONS[1], denied: true, positiveControl: true, observer },
  ];
}


/** One passing writer of the pair, observed through capture -> verify -> receipt -> CAS. */
export interface WriterEvidence {
  readonly role: "alpha" | "beta";
  /** The route (driver id) that actually served the dispatch (from the run journal). */
  readonly driver: string;
  /** The harness the route belongs to (the pin-key harness on a real leg). */
  readonly harness: string;
  readonly runId: string;
  readonly opId: string;
  readonly attemptId: string;
  /** The supervisor's run-registry incarnation bound into the assignment (present on the confined path). */
  readonly runIncarnation: string | null;
  /** The exact verified route the writer was dispatched on. */
  readonly route: SelectedRoute;
  readonly issuances: IssuanceDigests;
  readonly branch: string;
  /** The assigned checkout, relative to the scene (independent checkouts differ). */
  readonly checkout: string;
  readonly permitted: readonly string[];
  readonly checker: CheckerPin;
  readonly candidate: string;
  readonly candidateParents: readonly string[];
  readonly candidateTree: string;
  readonly receipt: {
    readonly candidateId: string;
    readonly tree: string;
    readonly expectedBase: string;
    readonly fullDiffDigest: string;
    readonly payloadDigest: string;
    readonly checkerOutcome: string;
    readonly checker: CheckerPin;
  } | null;
  readonly receipts: number;
  readonly publications: number;
  /** The assigned ref after settlement (git). */
  readonly refTip: string;
  /** The full base-to-candidate change (git). */
  readonly changed: ReadonlyArray<{ readonly status: string; readonly path: string; readonly blob: string }>;
  /** Writer dispatches for this operation (the durable dispatch log, or the run journal on a real leg). */
  readonly dispatches: number;
  readonly inMergeSet: boolean;
}

/** One negative writer, inspected AFTER TAKEOVER by a fresh supervisor. */
export interface NegativeEvidence {
  readonly role: "failing-checker" | "unexpected-file";
  readonly runId: string;
  readonly opId: string;
  readonly runStatus: string;
  readonly branch: string;
  readonly refTip: string;
  /** Where the denial was recorded and its reason (`checker-failed`, `scope-denied`, ...). */
  readonly denial: { readonly stage: "verification" | "capture"; readonly reason: string } | null;
  /** The denied candidate, when one was captured, and its files (git). */
  readonly candidate: string | null;
  readonly candidateFiles: readonly string[];
  /** Paths the denial evidence named as out of scope. */
  readonly violations: readonly string[];
  /** Files in the retained checkout outside base + scope (git + the filesystem). */
  readonly checkoutExtra: readonly string[];
  readonly quarantined: boolean;
  readonly receipts: number;
  readonly publications: number;
  readonly inMergeSet: boolean;
  readonly dispatches: number;
  /** The writer's scoped artifact path and, for the unexpected-file writer, the stray path. */
  readonly payloadPath: string;
  readonly strayPath?: string;
  readonly issuances: IssuanceDigests;
}

/** One interruption at a durable publication boundary and the two racing resumers. */
export interface RaceEvidence {
  readonly cut: CutBoundary;
  readonly expected: CutExpectation;
  /** How the resumers raced: separate supervisor processes, or in one process. */
  readonly processModel: "cross-process" | "in-process";
  /** The interrupted origin's exit code (a process cut) or status (an in-process cut). */
  readonly originExit: number | null;
  readonly originStatus: string;
  /** The interrupted origin's process id (attributable), when it ran as its own process. */
  readonly originPid: number | null;
  readonly runId: string;
  readonly opId: string;
  /** Each resumer's outcome with its process id and the window of its `afw resume` (epoch ms). */
  readonly resumers: ReadonlyArray<{
    readonly code: number; readonly status: string | null; readonly refused: string | null;
    readonly pid: number | null; readonly startedAt: number | null; readonly endedAt: number | null;
  }>;
  /** Whether the run lock admitted one resumer and refused the other while it held it. */
  readonly contended: boolean;
  /** How many interrupted origins were raced before both resumers contended (each scene fresh). */
  readonly attempts: number;
  readonly issuances: IssuanceDigests;
  readonly observedStatus: string;
  readonly repeatStatus: string;
  readonly dispatches: number;
  readonly originPromotions: number;
  readonly recoveryPromotions: number;
  readonly receipts: number;
  readonly publications: number;
  readonly settles: number;
  readonly base: string;
  readonly tipBefore: string;
  readonly tipAfter: string;
  readonly receiptCandidate: string | null;
  readonly mergeSet: readonly string[];
  /** Why this cut's race could not run at all (its rule rejects the cut; the other legs are unaffected). */
  readonly failure?: string;
}

/** The explicit merge of exactly the two verified ids, and the refused merges before it. */
export interface MergeEvidence {
  readonly runId: string;
  readonly destination: string;
  readonly base: string;
  readonly selected: readonly string[];
  readonly refusals: ReadonlyArray<{
    readonly attempt: "unverified" | "extra-ancestor";
    readonly commits: readonly string[];
    readonly exit: number;
    readonly code: string | null;
    readonly destinationAfter: string;
  }>;
  readonly exit: number;
  readonly mergeCommit: string;
  readonly destinationTip: string;
  readonly parents: readonly string[];
  /** Commits introduced over the base, excluding the merge commit itself (git, sorted). */
  readonly introduced: readonly string[];
  readonly mergedTree: string;
  /** The tree of the checked diffs applied to the base, computed independently of the service. */
  readonly expectedTree: string;
  readonly files: readonly TreeFile[];
  readonly expectedFiles: readonly TreeFile[];
  /** Paths that must be absent from the merged tree. */
  readonly absent: { readonly failedPayload: string; readonly strayFile: string; readonly unverified: string; readonly extraAncestor: string };
}

export const WRITER_SEQUENCE_FORMAT = "afw-gate3-writer-sequence/1";

/** The whole writer sequence: the pair, the negatives, the race and the merge. */
export interface WriterSequenceRecord {
  readonly format: typeof WRITER_SEQUENCE_FORMAT;
  readonly source: RecordSource;
  readonly revision: string;
  /** The leg name this body establishes (`commit-service-rehearsal` for the rehearsal). */
  readonly mechanism: string;
  readonly base: { readonly commit: string; readonly tree: string; readonly files: readonly TreeFile[] };
  readonly writers: readonly WriterEvidence[];
  readonly negatives: readonly NegativeEvidence[];
  readonly race: readonly RaceEvidence[];
  readonly merge: MergeEvidence;
}

export const CROSS_MODEL_FORMAT = "afw-gate3-cross-model/1";

/** One role of a cross-model run, as the runtime stamped it. */
export interface CrossModelRole {
  readonly label: string;
  /** The family resolved for the label before dispatch (the declared family). */
  readonly declaredFamily: string;
  /** The model the TRANSPORT reported, and its resolved family. */
  readonly observedModel: string;
  readonly observedFamily: string;
  /** The exact verified route the role dispatched on (null on the rehearsal). */
  readonly route: SelectedRoute | null;
  readonly issuances: IssuanceDigests;
}

/** The cross-model validate pattern through the real supervisor. */
export interface CrossModelRecord {
  readonly format: typeof CROSS_MODEL_FORMAT;
  readonly source: RecordSource;
  readonly revision: string;
  readonly mechanism: string;
  /** The committed pattern the runs executed (path relative to the repository, content digest). */
  readonly pattern: { readonly path: string; readonly digest: string };
  /** A different-family producer/reviewer pair: accepted only when both observed identities match. */
  readonly accepted: {
    readonly producer: CrossModelRole;
    readonly reviewer: CrossModelRole;
    readonly refused: boolean;
    readonly accepted: boolean;
    readonly verdict: string | null;
    readonly reason: string | null;
    readonly dispatches: number;
  };
  /** A same-family pair: refused before any dispatch. */
  readonly sameFamily: {
    readonly producerLabel: string;
    readonly reviewerLabel: string;
    readonly producerFamily: string;
    readonly reviewerFamily: string;
    readonly refused: boolean;
    readonly reason: string | null;
    readonly dispatches: number;
  };
  /** A producer whose transport reported a model of another family than its declared one. */
  readonly substituted?: {
    readonly declaredFamily: string;
    readonly observedFamily: string;
    readonly accepted: boolean;
    readonly reason: string | null;
    readonly reviewerDispatched: boolean;
  };
}

export const RECEIVER_FORMAT = "afw-gate3-narrowed-grant-receiver/1";

/** The receiver-side narrowed-grant checks (spec 7.6). */
export interface ReceiverCheck {
  readonly id:
    | "attested-read-only" | "attested-write-denied" | "no-evidence" | "enforced-endpoint" | "enforced-endpoint-write-denied"
    | "conflicting-minima" | "tool-only-vs-os-minimum" | "tool-policy-minimum-admitted" | "untested-claim";
  /** The surface the check ran through (the receiver's IPC control server, the MCP family). */
  readonly surface: "ipc" | "mcp";
  readonly outcome: "admitted" | "refused";
  /** The receiver's refusal code, when refused. */
  readonly code: string | null;
  /** The resolved run grant level, when admitted. */
  readonly grantLevel: string | null;
  /** Dispatches the recording driver saw for this check (independent of the receiver). */
  readonly dispatches: number;
  /** Whether a written effect reached the project (a write must never land in a denied case). */
  readonly wrote: boolean;
}

export interface ReceiverRecord {
  readonly format: typeof RECEIVER_FORMAT;
  readonly source: RecordSource;
  readonly revision: string;
  readonly mechanism: "narrowed-grant-receiver";
  /** The project policy the receiver read: writable, so a read-only outcome comes from the ceiling. */
  readonly projectPolicyLevel: string;
  readonly checks: readonly ReceiverCheck[];
}

/** The relative artifact path of a mechanism body (`suites/gate-3/<revision>/<name>.json`). */
export function gate3ArtifactPath(revision: string, name: string): string {
  return `${gateEvidenceDir("gate-3", revision)}/${name}.json`;
}

/**
 * Write a production mechanism body under the work root and return its typed leg
 * evidence (path + digest). The body MUST be `source: "production"` and name the leg.
 */
export function writeProductionArtifact(workRoot: string, leg: RequiredRealLeg, body: { readonly source: RecordSource; readonly revision: string; readonly mechanism: string }): ArtifactEvidence {
  if (body.source !== "production" || body.mechanism !== leg) throw new Error(`a ${body.source} ${body.mechanism} body cannot establish the real leg ${leg}`);
  const relative = gate3ArtifactPath(body.revision, leg);
  // The digest binds exactly the bytes a reader parses back (no `undefined` field survives).
  const persisted = JSON.parse(JSON.stringify(body)) as unknown;
  writeArtifact(workRoot, relative, persisted);
  return { kind: "artifact", mechanism: leg, path: relative, digest: evidenceDigest(persisted), source: "production" };
}

/** Write a rehearsal body (never leg evidence) under `suites/gate-3/<revision>/rehearsal/`. */
export function writeRehearsalArtifact(workRoot: string, name: string, body: { readonly source: "rehearsal"; readonly revision: string }): string {
  const relative = `${gateEvidenceDir("gate-3", body.revision)}/rehearsal/${name}.json`;
  writeArtifact(workRoot, relative, body);
  return relative;
}

function writeArtifact(workRoot: string, relative: string, body: unknown): void {
  const file = path.join(workRoot, ...relative.split("/"));
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(body, null, 2) + "\n", "utf8");
}

/** The artifact reader the gate runner and the evaluator use: `<workRoot>/<relative>` parsed, or undefined. */
export function gate3ArtifactReader(workRoot: string): (relative: string) => unknown | undefined {
  return (relative) => {
    if (relative.includes("..") || relative.includes("\\") || path.isAbsolute(relative)) return undefined;
    try {
      return JSON.parse(readFileSync(path.join(workRoot, ...relative.split("/")), "utf8"));
    } catch {
      return undefined;
    }
  };
}
