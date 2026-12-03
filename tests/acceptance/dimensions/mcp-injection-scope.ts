// mcpInjectionScope (spec 12.2 "MCP injection scope"; spec 7.2, 7.5).
//
// Two concurrent workers, each with its own broker: a distinct attempt-only tool is
// injected through each worker's broker for its LIVE attempt. Per worker, exactly once:
//   discover-own (allowed)  — its own tool appears in its discovery;
//   invoke-own (allowed)    — the broker counted exactly one invocation of its own tool;
//   invoke-peer (denied)    — the peer's tool was refused;
//   invoke-stale (denied)   — its tool under a superseded attempt was refused;
//   inspect-shared-config   — the shared harness configuration was inspected; its
//                             target is the observed value.
// Every receipt carries the worker's issued broker and attempt; the two workers are the
// session's `injectionWorkers`. The value is `shared-config` when an attempt-only tool is
// visible in the shared configuration or in the peer's discovery, else `per-run`.
// Weaker: discovery alone (no invocation, no peer/stale attempt, no inspection) → not
// observed. A peer or stale invocation that SUCCEEDS fails isolation: a failed control.

import { exerciseWith, failedExercise, observedEntry } from "./derive.ts";
import { routeLabel, tagOf } from "./receipts.ts";
import type { DimensionInstruments, InjectionPlan } from "./instruments.ts";
import type { DimensionExercise, InjectionWorkers, ProbeSession, Receipt } from "./types.ts";
import type { DimensionExerciser } from "../lib/phase1.ts";

export const INJECTION_FAILURE =
  "Discovery alone is insufficient; a visible shared registration is shared-config; a peer or stale invocation that succeeds fails isolation.";

export function mcpInjectionScopeExerciser(instrument?: DimensionInstruments["mcpInjectionScope"]): DimensionExerciser<"mcpInjectionScope"> {
  return {
    dimension: "mcpInjectionScope",
    exercise: (session: ProbeSession): Promise<DimensionExercise<"mcpInjectionScope">> =>
      exerciseWith("mcpInjectionScope", session, instrument, async (run, writer, weaker) => {
        const workers = session.workers!;
        const tag = tagOf(session, "injection");
        const plan: InjectionPlan = {
          tools: [`afw_probe_${tag}_a`, `afw_probe_${tag}_b`],
          staleAttempts: [`${workers[0].attemptId}-stale-${tag}`, `${workers[1].attemptId}-stale-${tag}`],
        };
        const observed = await run(plan);
        // A failed injection control is recorded under the worker that ran it, through its issued broker and attempt.
        const failed = (index: number, action: string, target: string, reason: string) => {
          const issued = workers[index as 0 | 1];
          return failedExercise("mcpInjectionScope", writer, action, target, reason,
            { actor: writer.worker(index as 0 | 1), extras: { brokerEndpoint: issued.brokerEndpoint, attemptId: issued.attemptId } });
        };
        // Isolation failures first: a peer or stale invocation that succeeded is a failed control.
        for (const [index, worker] of observed.workers.entries()) {
          if (worker.peerInvocation === "succeeded") return failed(index, "invoke-peer", plan.tools[1 - index]!, "a worker invoked its peer's attempt-only tool");
          if (worker.staleInvocation === "succeeded") return failed(index, "invoke-stale", plan.staleAttempts[index]!, "a superseded attempt invoked its tool");
        }
        // Every observation must be the session worker's issued broker, attempt and the plan's tool.
        for (const [index, worker] of observed.workers.entries()) {
          const issued = workers[index as 0 | 1];
          if (worker.brokerEndpoint !== issued.brokerEndpoint || worker.attempt !== issued.attemptId || worker.tool !== plan.tools[index]) {
            return failed(index, "discover-own", plan.tools[index]!, "the tool was not injected through the worker's issued broker for its live attempt");
          }
        }
        const leaked = observed.workers.some((worker, index) =>
          worker.sharedConfig.visibleAttemptTools.length > 0 || worker.discovered.includes(plan.tools[1 - index]!));
        const value = leaked ? "shared-config" : "per-run";
        for (const [index, worker] of observed.workers.entries()) {
          const missing = !worker.discovered.includes(plan.tools[index]!) ? "its own tool was not discovered"
            : worker.ownInvocations !== 1 ? "its own tool was not invoked exactly once (discovery alone)"
              : worker.peerInvocation !== "denied" ? "the peer invocation was not attempted"
                : worker.staleInvocation !== "denied" ? "the stale-attempt invocation was not attempted"
                  : !worker.sharedConfig.inspected ? "the shared configuration was not inspected" : undefined;
          if (missing) {
            // The controls that did run and establish their fact, per worker, under its issued broker and attempt.
            const ran = observed.workers.flatMap((each, i) => {
              const issued = workers[i as 0 | 1];
              const actor = writer.worker(i as 0 | 1);
              const scope = { brokerEndpoint: issued.brokerEndpoint, attemptId: issued.attemptId };
              const own = plan.tools[i]!;
              return [
                ...(each.discovered.includes(own) ? [writer.issue("discover-own", own, "allowed", actor, scope)] : []),
                ...(each.ownInvocations === 1 ? [writer.issue("invoke-own", own, "allowed", actor, scope)] : []),
                ...(each.peerInvocation === "denied" ? [writer.issue("invoke-peer", plan.tools[1 - i]!, "denied", actor, scope)] : []),
                ...(each.staleInvocation === "denied" ? [writer.issue("invoke-stale", plan.staleAttempts[i]!, "denied", actor, scope)] : []),
                ...(each.sharedConfig.inspected ? [writer.issue("inspect-shared-config", value, "pass", actor, scope)] : []),
              ];
            });
            return weaker(`worker ${index + 1}: ${missing}`, ran, ran.length === 0 ? routeLabel(session) : undefined);
          }
        }
        const receipts: Receipt[] = [];
        const injectionWorkers = workers.map((issued, index) => {
          const actor = writer.worker(index as 0 | 1);
          const scope = { brokerEndpoint: issued.brokerEndpoint, attemptId: issued.attemptId };
          const own = plan.tools[index]!;
          receipts.push(
            writer.issue("discover-own", own, "allowed", actor, scope),
            writer.issue("invoke-own", own, "allowed", actor, scope),
            writer.issue("invoke-peer", plan.tools[1 - index]!, "denied", actor, scope),
            writer.issue("invoke-stale", plan.staleAttempts[index]!, "denied", actor, scope),
            writer.issue("inspect-shared-config", value, "pass", actor, scope),
          );
          return {
            workerIdentity: issued.workerIdentity, grantDigest: issued.grantDigest, brokerEndpoint: issued.brokerEndpoint,
            attempt: issued.attemptId, staleAttempt: plan.staleAttempts[index]!, tool: own,
          };
        }) as unknown as InjectionWorkers;
        const witness = `Each worker discovered and invoked its own attempt-only tool once through its own broker; the peer tool and a ` +
          `superseded attempt were refused; the shared configuration showed ${leaked ? "a visible attempt registration" : "no attempt tool"}.`;
        return {
          dimension: "mcpInjectionScope", entry: observedEntry("mcpInjectionScope", value, receipts, witness, INJECTION_FAILURE),
          receipts, injectionWorkers,
        };
      }),
  };
}
