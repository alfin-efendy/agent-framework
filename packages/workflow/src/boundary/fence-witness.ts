import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { FenceBinding, IssuedFenceWitness, OperationAssignment, WriterFenceSource } from "../contracts/commit-service.ts";

export type FenceObservation = "terminated" | "fenced";
export interface JobObservation {
  readonly jobObject: string;
  readonly challenge: string;
  readonly assignment: OperationAssignment;
  readonly observation: FenceObservation;
  readonly evidence: string;
}
export interface ProcessFenceObserver {
  readonly provisioning: string;
  observe(assignment: OperationAssignment): JobObservation | undefined | Promise<JobObservation | undefined>;
}
function canonical(_key: string, item: unknown): unknown {
  if (!item || typeof item !== "object" || Array.isArray(item)) return item;
  return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}
function digest(value: unknown): string {
  return "sha-256:" + createHash("sha256").update(JSON.stringify(value, canonical)).digest("hex");
}
export function fenceBindingDigest(binding: FenceBinding): string { return digest(binding); }
export function fenceEvidenceDigest(binding: FenceBinding, observation: FenceObservation, evidence: string): string {
  return digest([binding, observation, evidence]);
}

/** The trusted launcher creates this source only after establishment. An OS
 * observer must independently report the job and assignment on its evidence. */
export class LauncherFenceSource implements WriterFenceSource {
  private readonly binding: FenceBinding;
  private witnessed?: IssuedFenceWitness;
  constructor(private readonly observer: ProcessFenceObserver, binding: FenceBinding, private readonly onFence: () => void) {
    this.binding = structuredClone(binding);
  }
  async observe(assignment: OperationAssignment): Promise<IssuedFenceWitness | undefined> {
    if (!isDeepStrictEqual(assignment, this.binding.assignment)) return;
    if (this.witnessed) return this.witnessed;
    const seen = await this.observer.observe(structuredClone(this.binding.assignment));
    if (!seen || seen.jobObject !== this.binding.jobObject || seen.challenge !== this.binding.challenge || !isDeepStrictEqual(seen.assignment, this.binding.assignment) ||
        typeof seen.evidence !== "string" || !seen.evidence.trim() ||
        (seen.observation !== "terminated" && seen.observation !== "fenced")) return;
    if (!this.witnessed) {
      const { runId, opId, attemptId } = seen.assignment;
      this.onFence();
      this.witnessed = Object.freeze({ runId, opId, attemptId, observation: seen.observation,
        bindingDigest: fenceBindingDigest(this.binding), evidenceDigest: fenceEvidenceDigest(this.binding, seen.observation, seen.evidence) });
    }
    return this.witnessed;
  }
}
