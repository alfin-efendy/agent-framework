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

/** How many times an inconsistent job listing is re-read before it is answered as unavailable. */
const LISTING_ATTEMPTS = 5;
/** Milliseconds between two reads of an inconsistent job listing. */
const LISTING_RETRY_MS = 10;

/**
 * One read of a job's live processes reconciled with the job's own accounting: the accounting
 * before and after must be identical (no member joined, left or ended meanwhile) and its active
 * count must equal the listing's length, each id listed once. Undefined on any failed or
 * inconsistent read — the caller never treats it as an empty job.
 */
function reconciledJobProcesses(api: WindowsApi, job: WinHandle): readonly { readonly pid: number; readonly creationTime: string }[] | undefined {
  try {
    const before = api.jobAccounting(job);
    const listed = api.jobProcesses(job);
    const after = api.jobAccounting(job);
    if (before.activeProcesses !== after.activeProcesses || before.totalProcesses !== after.totalProcesses ||
        before.terminatedProcesses !== after.terminatedProcesses) return undefined;
    if (listed.length !== after.activeProcesses) return undefined;
    if (new Set(listed.map((entry) => entry.pid)).size !== listed.length) return undefined;
    return listed;
  } catch { return undefined; }
}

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
   * cannot answer. The listing is RECONCILED with the job's own accounting: it is answered only
   * when the accounting read before and after it is unchanged and its active-process count equals
   * the listing's length, so a member that cannot be read (its object denies the supervisor) or a
   * member that left mid-read never shortens the answer. An inconsistent read is retried
   * (`LISTING_ATTEMPTS`, `LISTING_RETRY_MS` apart) and then answered as unavailable; only a job
   * the system reports as having zero active processes is ever answered as empty.
   */
  async listLiveProcesses(descriptor: EffectiveLaunchDescriptor): Promise<readonly WorkerJobProcess[] | undefined> {
    for (let attempt = 0; attempt < LISTING_ATTEMPTS; attempt++) {
      if (attempt > 0) await Bun.sleep(LISTING_RETRY_MS);
      // Resolved again before every (synchronous) read: a job the creator released or closed
      // while this listing waited is never read through a stale handle.
      const live = this.creator.createdJob(descriptor.assignment);
      if (!live || live.descriptor !== descriptor) return undefined;
      const listed = reconciledJobProcesses(this.api, live.job);
      if (listed) {
        return Object.freeze(listed.map(({ pid, creationTime }) =>
          Object.freeze({ pid, creationIdentity: "windows-process-creation-time:" + creationTime })));
      }
    }
    return undefined;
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
