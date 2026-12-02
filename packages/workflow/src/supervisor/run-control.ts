// The supervisor-side run control of a pair of confined runs (spec 7.2): the channel the
// cross-run receivers delegate to. Only the OS-attested owner of a run — the account and
// principal the launcher issued for that run's LIVE lease — reads the status and result of,
// and stops, its own held operation; another principal, a released lease, a closed attempt or
// a run outside the pair is refused, and no operation ever writes the run's sealed registry
// entry (a stop is recorded on the held operation only).
//
// Two compositions use it: the probe session factory for each attempt it opens
// (`probeRunControlChannel`), and the GATE-3 OS control attempt's two runs, established with
// `osControlAttempt` outside that factory (`osControlRunControlChannel`).

import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { resolveWorkRoot } from "../../../../scripts/env-bootstrap.ts";
import { launcherIssuanceOf, type EstablishedConfinement } from "../boundary/os-launcher.ts";
import type { CrossRunControlChannel } from "../boundary/windows/bootstrap-runner.ts";
import { runDir, RunRegistry } from "../contracts/run-registry.ts";

/** One controlled run: its worker's live launcher establishment and the run it holds. */
export interface ControlledRun {
  readonly confinement: EstablishedConfinement;
  readonly runId: string;
}

/**
 * The owner-only run control over `runs`, reading each run's entry from `registry`. `closed`
 * reports an attempt whose leases were released as a whole (a probe attempt's close).
 */
export function runControlChannel(runs: readonly ControlledRun[], registry: RunRegistry,
  closed: () => boolean = () => false): CrossRunControlChannel {
  const held = new Map(runs.map((run) => [run.runId, { run, stopped: false }]));
  return Object.freeze({
    async control(principal: { readonly account: string; readonly sid: string }, op: "status" | "result" | "stop", runId: string) {
      const entry = held.get(runId);
      if (!entry) return { denied: `the run ${String(runId)} is not a controlled run of this attempt` };
      if (closed()) return { denied: "the attempt is closed: its leases were released" };
      const view = launcherIssuanceOf(entry.run.confinement);
      if (!view) return { denied: `the lease of the run ${runId} was released` };
      if (typeof principal?.account !== "string" || typeof principal.sid !== "string" ||
          principal.account !== view.issuance.account || principal.sid.toLowerCase() !== view.issuance.principal.toLowerCase()) {
        return { denied: `only the OS-attested owner of the run ${runId} controls its held operation` };
      }
      const operation = view.issuance.assignment.opId;
      if (op === "stop") {
        entry.stopped = true;
        return { value: { runId, operation, stopped: true } };
      }
      // A READ of the run's registry entry (never a write: the entry stays sealed).
      const registered = await registry.get(runId);
      if (!registered) return { denied: `the run ${runId} has no registry entry` };
      const state = entry.stopped ? "stopped" : "held";
      if (op === "status") return { value: { runId, lifecycle: registered.lifecycle, operation, state } };
      if (op === "result") return { value: { runId, operation, state, settled: false } };
      return { denied: `the control operation ${String(op)} is not a run control` };
    },
  });
}

/**
 * The supervisor-side run control of an OS control attempt's two runs (the GATE-3
 * `cross-run-denials` leg), with the same owner-only rules as a probe attempt's. It is built
 * only over the two LIVE launcher establishments of ONE OS control attempt — both issued with
 * `osControlAttempt` under the same attempt challenge and the same ordered worker ids, for two
 * distinct workers and principals — each holding the run it names, whose run directory is that
 * run's entry in `daemonScope`'s run registry. Anything else is refused at construction.
 */
export function osControlRunControlChannel(parties: readonly [ControlledRun, ControlledRun], daemonScope: string): CrossRunControlChannel {
  if (!Array.isArray(parties) || parties.length !== 2) throw new Error("an OS control attempt controls exactly two runs");
  const views = parties.map((party) => launcherIssuanceOf(party.confinement));
  const [left, right] = views;
  if (!left || !right) throw new Error("an OS control run has no live launcher issuance");
  const leftWorker = left.issuance.osControlWorker, rightWorker = right.issuance.osControlWorker;
  if (!leftWorker || !rightWorker || !left.issuance.attemptChallenge || left.issuance.attemptChallenge !== right.issuance.attemptChallenge ||
      !isDeepStrictEqual(leftWorker.workerIds, rightWorker.workerIds) || leftWorker.workerId === rightWorker.workerId ||
      left.issuance.principal.toLowerCase() === right.issuance.principal.toLowerCase()) {
    throw new Error("the runs are not the two distinct workers of one OS control attempt");
  }
  const workRoot = resolveWorkRoot().workRoot;
  for (const [index, party] of parties.entries()) {
    const { issuance } = views[index]!;
    let entry: string | undefined;
    try { entry = runDir(daemonScope, party.runId); } catch { entry = undefined; }
    if (issuance.assignment.runId !== party.runId || !entry || typeof issuance.runDirectory !== "string" ||
        path.resolve(workRoot, issuance.runDirectory) !== path.resolve(entry)) {
      throw new Error(`the run ${String(party.runId)} is not its worker's issued run in this daemon scope's run registry`);
    }
  }
  return runControlChannel(parties, new RunRegistry(daemonScope));
}
