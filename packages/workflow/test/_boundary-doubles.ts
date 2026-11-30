import { isDeepStrictEqual } from "node:util";
import { mkdtempSync } from "node:fs";
import * as path from "node:path";
import { resolveWorkRoot } from "../../../scripts/env-bootstrap.ts";
import { PerWorkerBrokerEndpoint, PooledIdentitySource } from "../src/boundary/index.ts";
import type { BoundaryConfig } from "../src/execution-boundary.ts";
export { InProcessPolicyBoundary as TestDoubleBoundary } from "../src/execution-boundary.ts";
import { fenceEvidenceDigest, type FenceObservation } from "../src/boundary/fence-witness.ts";
import type { FenceBinding, OperationAssignment, WriterFenceSource, WriterFenceWitness } from "../src/contracts/commit-service.ts";
export function fixtureFenceBinding(assignment: OperationAssignment, jobObject = "job"): FenceBinding {
  return { assignment, jobObject, checkout: "fixture-checkout", grantCanonical: "test-grant", challenge: "current-generation" };
}
export class TestDoubleFenceSource implements WriterFenceSource {
  constructor(
    private readonly subject: OperationAssignment,
    private readonly observation: FenceObservation,
    private readonly exitFact: string,
  ) {}

  observe(assignment: OperationAssignment): WriterFenceWitness | undefined {
    if (!isDeepStrictEqual(this.subject, assignment) || !this.exitFact.trim()) return;
    const evidence = this.exitFact;
    return {
      runId: assignment.runId,
      opId: assignment.opId,
      attemptId: assignment.attemptId,
      observation: this.observation,
      evidenceDigest: fenceEvidenceDigest(fixtureFenceBinding(assignment), this.observation, evidence),
    };
  }
}

export function offlinePool(accounts: readonly string[], workRoot = mkdtempSync(path.join(resolveWorkRoot().workRoot, "suites", "lease-")),
  principal = (account: string) => account.toLowerCase()) {
  class FixturePool extends PooledIdentitySource {
    protected override leaseRoot() { return workRoot; }
    protected override resolvePrincipal(account: string) { return principal(account); }
  }
  return new FixturePool(accounts);
}
export function launchFixture(workerId: string, config: BoundaryConfig) {
  const runId = workerId + "-run", stepId = workerId + "-step", attemptId = workerId + "-attempt";
  const broker = new PerWorkerBrokerEndpoint<string>({ authority: { workerId, runId, stepId, attemptId, grant: config.grant },
    callbacks: ["result-tool"] }, () => undefined);
  const assignment: OperationAssignment = { runId, opId: workerId + "-op", attemptId, branch: "assigned",
    expectedBase: "a".repeat(40), permitted: [{ path: "out.txt", kinds: ["add"] }],
    checker: { id: "fixture", revision: 1, digest: "sha-256:" + "0".repeat(64) },
    inputDigest: "sha-256:" + "1".repeat(64), deadlineAt: Date.now() + 60000 };
  return { workerId, assignment, stepId, config: { ...config, brokerEndpoint: broker.endpoint }, broker,
    executable: process.execPath, executableRevision: process.versions.bun, route: "offline-inspection", challenge: "challenge-current" };
}
