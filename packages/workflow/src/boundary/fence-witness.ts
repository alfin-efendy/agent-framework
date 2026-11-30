// The trusted fence witness (the launcher's `observe`, wave-2 commit-service seam).
//
// The supervisor-owned commit service (spec 7.3 step 2) may capture a candidate
// only after it has established that **the worker process tree has exited or lost
// write access** to its checkout. That establishment is a trusted observation the
// LAUNCHER owns — a worker cannot attest to its own fencing. The commit service
// calls `WriterFenceSource.observe(assignment)` and, on a witness bound to the same
// run/op/attempt, appends the `writer-fenced` journal record; a missing or
// mismatched witness keeps capture **pending** (fail-closed).
//
// This module provides the REAL launcher-owned source (backed by the Job Object
// process-tree observer, which only exists on the provisioned Windows runner) and
// an offline **test double** that returns a deterministic witness bound to the
// assignment, derived from the observed exit/fence facts — never a bare constant.

import { createHash } from "node:crypto";
import type {
  OperationAssignment,
  WriterFenceSource,
  WriterFenceWitness,
} from "../contracts/commit-service.ts";

/** How the worker lost its write capability for an attempt. */
export type FenceObservation = "terminated" | "fenced";

/**
 * The Job-Object-backed process-tree observer the real launcher owns. It reports,
 * for a given attempt, whether the worker process tree has exited (`terminated`)
 * or has had its write access to the checkout revoked (`fenced`), together with the
 * raw evidence (the exit record / the ACL-revocation record) the digest binds. It
 * returns `undefined` while the worker still holds its write capability.
 */
export interface ProcessFenceObserver {
  /** A durable, non-secret identifier for the observer implementation (recorded). */
  readonly provisioning: string;
  observe(
    assignment: OperationAssignment,
  ):
    | { readonly observation: FenceObservation; readonly evidence: string }
    | undefined
    | Promise<{ readonly observation: FenceObservation; readonly evidence: string } | undefined>;
}

/**
 * Bind the fence evidence to the exact run/op/attempt plus the observed fact, so
 * the digest changes with the attempt and with what was actually observed. It is
 * never a constant: a fabricated witness from a fixed digest cannot stand in for a
 * real observation.
 */
export function fenceEvidenceDigest(
  assignment: Pick<OperationAssignment, "runId" | "opId" | "attemptId">,
  observation: FenceObservation,
  evidence: string,
): string {
  const hash = createHash("sha256")
    .update(
      JSON.stringify({
        runId: assignment.runId,
        opId: assignment.opId,
        attemptId: assignment.attemptId,
        observation,
        evidence,
      }),
      "utf8",
    )
    .digest("hex");
  return `sha-256:${hash}`;
}

/**
 * The real launcher-owned fence source. On the provisioned runner it wraps the Job
 * Object process-tree observer; on a host without a live confined worker (this dev
 * host, where no `ProcessFenceObserver` is supplied) `observe` returns `undefined`,
 * so the commit service keeps capture **pending** rather than acting on an
 * unwitnessed fence. It never synthesises a witness.
 */
export class LauncherFenceSource implements WriterFenceSource {
  constructor(private readonly observer?: ProcessFenceObserver) {}

  async observe(assignment: OperationAssignment): Promise<WriterFenceWitness | undefined> {
    const seen = await this.observer?.observe(assignment);
    if (!seen) return undefined; // honest-defer: no witnessed fence yet → pending
    return {
      runId: assignment.runId,
      opId: assignment.opId,
      attemptId: assignment.attemptId,
      observation: seen.observation,
      evidenceDigest: fenceEvidenceDigest(assignment, seen.observation, seen.evidence),
    };
  }
}

/**
 * The offline test-double fence source. It returns a deterministic witness bound
 * to the assignment's run/op/attempt, with its evidence digest derived from a
 * recorded exit/fence fact and the attempt id (not a bare constant), so unit tests
 * can prove the commit-service fence contract offline without a real worker.
 */
export class TestDoubleFenceSource implements WriterFenceSource {
  constructor(
    private readonly observation: FenceObservation = "terminated",
    private readonly exitFact: string = "test-double-process-exit",
  ) {}

  observe(assignment: OperationAssignment): WriterFenceWitness {
    const evidence = `${this.exitFact}:${assignment.attemptId}`;
    return {
      runId: assignment.runId,
      opId: assignment.opId,
      attemptId: assignment.attemptId,
      observation: this.observation,
      evidenceDigest: fenceEvidenceDigest(assignment, this.observation, evidence),
    };
  }
}
