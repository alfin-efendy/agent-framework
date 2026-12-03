// The Job Object fence observer (spec 7.3; plan W6-OSB deliverable 5).
//
// The launcher's fence source asks it, for one issued assignment, whether the worker is
// fenced. A DACL change never revokes access the OS already granted to an OPEN handle,
// so a fence witness rests ONLY on the OS reporting that no process of the worker
// remains — every job of the worker's session (its work child, any bootstrap stage and
// any receiver, all of which run as the worker principal) observed with an active
// process count of 0, and no created child left outside a job:
//   - `terminated` when every such job is already empty;
//   - `fenced` when processes lingered: the worker's write grant on its checkout is
//     revoked and verified first (no new open can succeed), every non-empty job is
//     terminated, and the OS then reports every job EMPTY within the quiescence window.
//     A failed termination, a job still reporting a live process, an unreadable count
//     or a lingering orphan yields NO witness (the fence is retried later).
// The evidence is a digest of what the OS reported (the job accounting before and after,
// and the verified DACL), bound to the job label, the fresh challenge and the assignment.
// Nothing is reported before the worker's work child was created (there is no job to
// observe).

import { evidenceDigest } from "@afw/schemas";
import type { OperationAssignment } from "../../contracts/commit-service.ts";
import type { JobObservation } from "../fence-witness.ts";
import type { EffectiveLaunchDescriptor, WorkerJobObserver, WorkerJobProcess } from "../os-launcher.ts";
import type { WindowsConfinementApplier } from "./applier.ts";
import type { WindowsConfinedChildCreator } from "./creator.ts";
import type { JobAccounting, WindowsApi, WinHandle } from "./win-api.ts";

export const WINDOWS_FENCE_PROVISIONING = "windows-job-object-accounting/2";

export interface JobObjectFenceOptions {
  /** Milliseconds to wait for terminated jobs to be observed empty. */
  readonly quiesceTimeoutMs?: number;
}

export class JobObjectFenceObserver implements WorkerJobObserver {
  readonly provisioning = WINDOWS_FENCE_PROVISIONING;
  readonly #quiesceMs: number;
  constructor(private readonly api: WindowsApi, private readonly creator: WindowsConfinedChildCreator,
    private readonly applier: WindowsConfinementApplier, options: JobObjectFenceOptions = {}) {
    this.#quiesceMs = options.quiesceTimeoutMs ?? 5_000;
  }

  async observe(assignment: OperationAssignment): Promise<JobObservation | undefined> {
    const live = this.creator.createdJob(assignment);
    if (!live) return undefined;
    const { descriptor } = live;
    const residue = this.creator.residue(descriptor);
    // A created child outside any job can never be accounted for: no witness.
    if (residue.orphans !== 0) return undefined;
    const jobs = residue.jobs.includes(live.job) ? residue.jobs : [live.job, ...residue.jobs];
    const bound = { runId: descriptor.assignment.runId, opId: descriptor.assignment.opId, attemptId: descriptor.assignment.attemptId };
    const witness = (observation: "terminated" | "fenced", evidence: string): JobObservation => ({
      jobObject: descriptor.jobObject, challenge: descriptor.challenge, assignment: structuredClone(descriptor.assignment), observation, evidence,
    });
    const before = this.#accounting(jobs);
    if (!before) return undefined;
    if (before.every((entry) => entry.activeProcesses === 0)) {
      return witness("terminated", evidenceDigest({ fence: "afw-windows-job-empty/2", job: descriptor.jobObject, challenge: descriptor.challenge,
        assignment: bound, accounting: before }));
    }
    // Processes linger: no new open may succeed (the write grant is revoked and verified),
    // then every non-empty job is terminated; a failed termination is never a fence.
    let revoked: string;
    try { revoked = await this.applier.fenceWritesAsync(descriptor); } catch { return undefined; }
    for (let i = 0; i < jobs.length; i++) {
      if (before[i]!.activeProcesses === 0) continue;
      try { this.api.terminateJob(jobs[i]!, 1); } catch { return undefined; }
    }
    const after = await this.#empty(jobs);
    if (!after) return undefined;
    return witness("fenced", evidenceDigest({ fence: "afw-windows-write-fenced/2", job: descriptor.jobObject, challenge: descriptor.challenge,
      assignment: bound, before, after, revoked }));
  }

  /**
   * The issued worker's job's OWN live processes as the OS lists them (supervisor only: the
   * launcher's `listLiveJobProcesses` is the one caller), each confirmed a member of that job
   * and identified by its OS creation time, so a reused process id is told apart. Undefined —
   * never an empty list — when the worker's job is not live for this exact issuance or the OS
   * cannot answer; an empty list is an observed empty job.
   */
  listLiveProcesses(descriptor: EffectiveLaunchDescriptor): readonly WorkerJobProcess[] | undefined {
    const live = this.creator.createdJob(descriptor.assignment);
    if (!live || live.descriptor !== descriptor) return undefined;
    try {
      return Object.freeze(this.api.jobProcesses(live.job).map(({ pid, creationTime }) =>
        Object.freeze({ pid, creationIdentity: "windows-process-creation-time:" + creationTime })));
    } catch { return undefined; }
  }

  /** Every job's accounting as the OS reports it (undefined when any read fails). */
  #accounting(jobs: readonly WinHandle[]): JobAccounting[] | undefined {
    try { return jobs.map((job) => this.api.jobAccounting(job)); } catch { return undefined; }
  }

  /** Poll until the OS reports every job EMPTY (undefined on a failed read or when the window closes). */
  async #empty(jobs: readonly WinHandle[]): Promise<JobAccounting[] | undefined> {
    const deadline = Date.now() + this.#quiesceMs;
    for (;;) {
      const accounting = this.#accounting(jobs);
      if (!accounting) return undefined;
      if (accounting.every((entry) => entry.activeProcesses === 0)) return accounting;
      if (Date.now() > deadline) return undefined;
      await Bun.sleep(10);
    }
  }
}
