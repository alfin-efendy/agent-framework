// The Job Object fence observer (spec 7.3; plan W6-OSB deliverable 5).
//
// The launcher's fence source asks it, for one issued assignment, whether the worker is
// fenced. It reads the worker's restricted job from the OS:
//   - `terminated` when the job's active process count is 0 (the whole tree is gone);
//   - `fenced` when processes linger: the worker's write grant on its checkout is
//     revoked and verified (no write right remains), and the job is then terminated.
// The evidence is a digest of what the OS reported (the job accounting or the verified
// DACL), bound to the job label, the fresh challenge and the assignment. Nothing is
// reported before the worker's child was created (there is no job to observe).

import { evidenceDigest } from "@afw/schemas";
import type { OperationAssignment } from "../../contracts/commit-service.ts";
import type { JobObservation, ProcessFenceObserver } from "../fence-witness.ts";
import type { WindowsConfinementApplier } from "./applier.ts";
import type { WindowsConfinedChildCreator } from "./creator.ts";
import type { WindowsApi } from "./win-api.ts";

export const WINDOWS_FENCE_PROVISIONING = "windows-job-object-accounting/1";

export class JobObjectFenceObserver implements ProcessFenceObserver {
  readonly provisioning = WINDOWS_FENCE_PROVISIONING;
  constructor(private readonly api: WindowsApi, private readonly creator: WindowsConfinedChildCreator,
    private readonly applier: WindowsConfinementApplier) {}

  observe(assignment: OperationAssignment): JobObservation | undefined {
    const live = this.creator.createdJob(assignment);
    if (!live) return undefined;
    const { descriptor, job } = live;
    const bound = { runId: descriptor.assignment.runId, opId: descriptor.assignment.opId, attemptId: descriptor.assignment.attemptId };
    let accounting;
    try { accounting = this.api.jobAccounting(job); } catch { return undefined; }
    if (accounting.activeProcesses === 0) {
      return { jobObject: descriptor.jobObject, challenge: descriptor.challenge, assignment: structuredClone(descriptor.assignment),
        observation: "terminated",
        evidence: evidenceDigest({ fence: "afw-windows-job-empty/1", job: descriptor.jobObject, challenge: descriptor.challenge, assignment: bound, accounting }) };
    }
    let revoked: string;
    try { revoked = this.applier.fenceWrites(descriptor); } catch { return undefined; }
    try { this.api.terminateJob(job, 1); } catch { /* the write fence already holds */ }
    return { jobObject: descriptor.jobObject, challenge: descriptor.challenge, assignment: structuredClone(descriptor.assignment),
      observation: "fenced",
      evidence: evidenceDigest({ fence: "afw-windows-write-fenced/1", job: descriptor.jobObject, challenge: descriptor.challenge, assignment: bound,
        accounting, revoked }) };
  }
}
