// The supervisor cut at each durable publication boundary (spec 7.3 recovery table;
// plan phase-1-wave-6-7 section 6, `interrupt-race-resumers`).
//
// GATE-3 interrupts a passing writer around ref publication through the TRUSTED
// operator seam `commitServiceFactory` (a daemon option no client route can reach):
// the factory builds the REAL `SupervisorCommitService` and wraps its steps so the
// supervisor process stops exactly at one durable boundary. The stop is either a hard
// process exit (the supervisor process dies with only the state written so far — the
// rehearsal's origin runs in a child process) or the journal's `InjectedFault` (the
// in-process interruption the supervisor routes through its interrupted path).
//
// The boundaries, in sequence order:
//   before-capture  the worker finished; nothing captured (no trustworthy checkpoint)
//   candidate       the candidate checkpoint is durable; no receipt
//   receipt         the passing receipt is durable; the assigned ref is still at base
//   ref-moved       the conditional ref update applied; no publication record
//   publication     the publication record is durable; the run never settled

import {
  InjectedFault,
  SupervisorCommitService,
  TrustedWriterVerification,
  type CheckerRunner,
  type CommitReceipt,
  type CommitService,
  type WorkflowDaemonOptions,
  type WriterFenceSource,
} from "@afw/workflow";
import { spawnSync } from "node:child_process";

export const CUT_BOUNDARIES = ["before-capture", "candidate", "receipt", "ref-moved", "publication"] as const;
export type CutBoundary = (typeof CUT_BOUNDARIES)[number];

/** The exit code of a supervisor process that was cut at its boundary. */
export const CUT_EXIT_CODE = 86;

/** What spec 7.3 requires after the cut, from two racing resumers. */
export interface CutExpectation {
  /** The recovered run status the lock owner, the observer and the repeat all report. */
  readonly status: "completed" | "blocked";
  /** Ref moves the interrupted origin performed before the cut (git reflog). */
  readonly originPromotions: 0 | 1;
  /** Ref moves recovery performed (owner + loser + repeat together). */
  readonly recoveryPromotions: 0 | 1;
}

export const CUT_TABLE: Readonly<Record<CutBoundary, CutExpectation>> = {
  "before-capture": { status: "blocked", originPromotions: 0, recoveryPromotions: 0 },
  candidate: { status: "completed", originPromotions: 0, recoveryPromotions: 1 },
  receipt: { status: "completed", originPromotions: 0, recoveryPromotions: 1 },
  "ref-moved": { status: "completed", originPromotions: 1, recoveryPromotions: 0 },
  publication: { status: "completed", originPromotions: 1, recoveryPromotions: 0 },
};

export interface CutPlan {
  readonly boundary: CutBoundary;
  /** `exit`: the supervisor process dies; `fault`: the in-process interrupted path. */
  readonly action: "exit" | "fault";
}

type Factory = NonNullable<WorkflowDaemonOptions["commitServiceFactory"]>;

function stop(plan: CutPlan): never {
  if (plan.action === "exit") process.exit(CUT_EXIT_CODE);
  throw new InjectedFault(`GATE-3 cut at the ${plan.boundary} boundary`);
}

/**
 * The conditional ref update the journal's publication performs, applied directly (the
 * `ref-moved` cut dies after it and before the publication record). Old value: the
 * receipt's expected base; new value: the receipt's exact commit id.
 */
function applyConditionalUpdate(repository: string, receipt: CommitReceipt): void {
  const result = spawnSync("git", ["update-ref", `refs/heads/${receipt.branch}`, receipt.candidateId, receipt.expectedBase], {
    cwd: repository, windowsHide: true, encoding: "utf8",
  });
  if ((result.status ?? 1) !== 0) throw new Error(`the conditional ref update failed: ${result.stderr}`);
}

/**
 * The trusted commit-service factory of the GATE-3 writer sequence: the real
 * `SupervisorCommitService` over the trusted writer verification and the pinned-checker
 * runner, with an optional cut at one boundary. `fence` overrides the supervisor's fence
 * source (the rehearsal's offline witness); production passes the launcher's own source.
 */
export function gate3CommitServiceFactory(options: {
  readonly checker: CheckerRunner;
  readonly fence?: WriterFenceSource;
  readonly cut?: CutPlan;
}): Factory {
  return ({ journal, repository, fenceSource }) => {
    const service = new SupervisorCommitService(journal, repository, new TrustedWriterVerification(repository, options.checker),
      options.fence ?? fenceSource);
    const cut = options.cut;
    const wrapped: CommitService = {
      bindAssignment: (assignment) => service.bindAssignment(assignment),
      async captureCandidate(assignment, payload, completion) {
        if (cut?.boundary === "before-capture") stop(cut);
        const captured = await service.captureCandidate(assignment, payload, completion);
        if (cut?.boundary === "candidate" && !("state" in captured)) stop(cut);
        return captured;
      },
      async verifyCandidate(assignment, candidate) {
        const verdict = await service.verifyCandidate(assignment, candidate);
        if (cut?.boundary === "receipt" && verdict.verdict === "pass") stop(cut);
        return verdict;
      },
      async publish(receipt) {
        if (cut?.boundary === "ref-moved") {
          applyConditionalUpdate(repository, receipt);
          stop(cut);
        }
        const published = await service.publish(receipt);
        if (cut?.boundary === "publication" && published.published) stop(cut);
        return published;
      },
      merge: (request) => service.merge(request),
    };
    return wrapped;
  };
}
