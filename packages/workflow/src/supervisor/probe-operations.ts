// The supervisor-side probe operations of ONE verified probe attempt (Round C W67-INSTR's
// needs-W6-WIRE-C; the seams `instruments/seams.ts` declares). Each is operator-only trusted
// composition, built only over an attempt this daemon's probe session factory opened, and
// each fact it returns is the supervisor's own record — the launcher's issuance and release,
// the attempt driver's own settlement and lookup, the per-worker brokers behind the
// production grant check, the supervisor's admission ledger, the supervisor's own scan of a
// checkout — never a worker's or a harness's report. A fact the supervisor cannot read fails
// closed (`undefined`, a typed refusal or a named missing implementation), never a guess.

import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { verifyCapabilityEvidence } from "@afw/schemas";
import type { BackendHandle, DispatchRecovery } from "../contracts/backend-handle.ts";
import { lookupRecordedOperation } from "../drivers/operation-recovery.ts";
import type { McpBrokerTransport } from "../contracts/broker.ts";
import type { ProbeAttempt } from "../contracts/probe-handoff.ts";
import type { AdmissionRequest } from "../contracts/admission.ts";
import type { DispatchRequest, Settlement } from "../drivers/types.ts";
import type {
  OperationProcessObserver, ProbeHeldOperation, ProbeOperation, ProbeOperationDispatcher, ProbeOperationOutcome, ProbeWorkerBrokers,
  UsageLedgerProbe,
} from "../instruments/seams.ts";
import { implementationAbsence, InstrumentSourceUnavailable } from "../instruments/source.ts";
import { routeMetering } from "./budget-metering.ts";
import { GrantCheckedBroker } from "./confined-dispatch.ts";
import { probeAttemptRuntime, type ProbeAttemptRuntime, type ProbeLeasedWorker } from "./probe-session.ts";

const LABEL = /^[a-z0-9][a-z0-9-]*$/;
/** How long a held operation's dispatch may take to report its first backend handle before `hold` returns. */
const HOLD_START_MS = 5_000;
/** How long `lateResult` waits for a settlement after the cancel. */
const LATE_RESULT_MS = 10_000;

/** The usage ledger probe of each attempt (its turn is opened once, on the daemon's admission owner). */
const usageProbes = new WeakMap<ProbeAttemptRuntime, UsageLedgerProbe>();
/** The attempt workers whose one held operation was already dispatched, per attempt (across every dispatcher of it). */
const dispatchedWorkers = new WeakMap<ProbeAttemptRuntime, Set<number>>();

/** The runtime of a LIVE attempt this daemon opened (undefined for any other object or a closed attempt). */
function liveRuntime(attempt: ProbeAttempt): ProbeAttemptRuntime | undefined {
  const runtime = probeAttemptRuntime(attempt);
  return runtime && !runtime.closed() ? runtime : undefined;
}

/** The request of one probe operation on a worker (every value the operation's plan, the supervisor's or the worker's issued one). */
function operationRequest(worker: ProbeLeasedWorker, operation: ProbeOperation, opId: string): DispatchRequest {
  return {
    ...worker.request,
    opId, callIdentity: `probe-${operation.label}`, prompt: operation.prompt, model: operation.model, effort: operation.effort,
    ...(operation.schema ? { schema: { ...operation.schema } } : {}),
    ...(operation.outputCap !== undefined ? { outputCap: operation.outputCap } : {}),
    interaction: operation.interaction ?? "autonomous",
    confinement: worker.confinement.spawn,
  };
}

function requireOperation(operation: ProbeOperation): void {
  if (!operation || typeof operation.label !== "string" || !LABEL.test(operation.label) ||
      typeof operation.prompt !== "string" || typeof operation.model !== "string" || typeof operation.effort !== "string") {
    throw new TypeError("a probe operation needs a portable label, a prompt, a model and an effort");
  }
}

/**
 * The supervisor's admission of a per-call output cap (spec 4.3): the cap is admitted only on
 * a route that enforces it, through the supervisor's own ledger. Returns the refusal code, or
 * undefined when admitted (or no cap was asked for).
 */
function capRefusal(runtime: ProbeAttemptRuntime, request: DispatchRequest, operation: ProbeOperation): string | undefined {
  if (operation.outputCap === undefined) return undefined;
  if (!runtime.admission) {
    throw new InstrumentSourceUnavailable("hardCallCap", implementationAbsence("W6-WIRE-C",
      "probeOperationDispatcher(attempt) admission (the probe-scoped daemon's AdmissionOwner)",
      "the probe session factory was composed without the daemon's admission owner, so a per-call cap cannot be admitted"));
  }
  const identity = `probe-cap:${request.attemptId}`;
  const ledger = runtime.admission.open({ mode: "standalone", identity, total: null });
  const admission: AdmissionRequest = { runId: identity, opId: request.opId, outputTokenCap: operation.outputCap,
    ...(routeMetering(runtime.driver).enforcesOutputCap ? { route: runtime.driver.id } : {}) };
  const decision = ledger.admit(admission);
  if (decision.admitted) {
    ledger.release({ runId: identity, opId: request.opId });
    return undefined;
  }
  return typeof decision.reason === "string" ? decision.reason : (decision.reason as { code?: string }).code ?? "admission-refused";
}

/**
 * needs-W6-WIRE-C — the operator-only per-operation dispatcher of ONE verified probe attempt
 * this daemon opened (undefined for any other object, or once the attempt is closed). Each
 * `dispatch` establishes a FRESH confined worker through the attempt's launcher, dispatches
 * through the attempt's registered driver instance with the production context of that
 * worker, and releases the worker accountably; each attempt worker admits exactly one
 * `dispatchOnWorker`. A refusal before dispatch — the route's own preflight or the
 * supervisor's admission — never reaches the driver.
 */
export function probeOperationDispatcher(attempt: ProbeAttempt): ProbeOperationDispatcher | undefined {
  const runtime = liveRuntime(attempt);
  if (!runtime) return undefined;
  const handles = new Map<string, BackendHandle[]>();
  const used = dispatchedWorkers.get(runtime) ?? new Set<number>();
  dispatchedWorkers.set(runtime, used);
  const record = (opId: string) => (handle: BackendHandle) => {
    const list = handles.get(opId) ?? [];
    list.push(structuredClone(handle));
    handles.set(opId, list);
  };
  const refusedBefore = (request: DispatchRequest, operation: ProbeOperation): string | undefined => {
    const signal = new AbortController().signal;
    let envelope;
    try { envelope = runtime.driver.preflight?.(request, runtime.contextFor(worker(request), signal)); } catch { envelope = undefined; }
    return envelope?.code ?? capRefusal(runtime, request, operation);
  };
  // The worker a request was built for (a request carries its worker's issued confinement).
  const workers = new Map<string, ProbeLeasedWorker>();
  const worker = (request: DispatchRequest) => workers.get(request.attemptId)!;
  const settle = async (target: ProbeLeasedWorker, request: DispatchRequest, signal: AbortSignal): Promise<Settlement> =>
    await runtime.driver.dispatch(request, runtime.contextFor(target, signal, record(request.opId)));

  const dispatcher: ProbeOperationDispatcher = {
    async dispatch(operation) {
      requireOperation(operation);
      if (runtime.closed()) throw new Error("the probe attempt is closed");
      if (operation.tools?.length || operation.staleAttempt !== undefined) {
        throw new Error("attempt-only tools and a superseded attempt run only on the attempt's own workers (dispatchOnWorker)");
      }
      const fresh = await runtime.establishFresh(operation.label);
      workers.set(fresh.attemptId, fresh);
      try {
        const request = operationRequest(fresh, operation, fresh.opId);
        const code = refusedBefore(request, operation);
        if (code !== undefined) return { dispatched: false, request, code };
        const settlement = await settle(fresh, request, new AbortController().signal);
        return { dispatched: true, request, settlement };
      } finally {
        await runtime.releaseWorker(fresh);
      }
    },

    async dispatchOnWorker(index, operation) {
      requireOperation(operation);
      if (index !== 0 && index !== 1) throw new TypeError("an attempt has exactly two workers");
      if (runtime.closed()) throw new Error("the probe attempt is closed");
      if (used.has(index)) throw new Error(`the attempt's worker ${index === 0 ? "a" : "b"} already ran its one held operation`);
      // Presenting a superseded attempt to the worker's broker needs a credential of that
      // attempt on the per-worker broker and the broker's own refusal record, which neither
      // the broker contract nor the endpoint offers yet: a named missing implementation (the
      // worker's one held operation is NOT consumed), never a turn run without its stale control.
      if (operation.staleAttempt !== undefined) {
        throw new InstrumentSourceUnavailable("mcpInjectionScope", implementationAbsence("contract",
          "a superseded-attempt credential on a per-worker broker and its refusal record (contracts/broker.ts WorkerBroker, boundary/broker-endpoint.ts)",
          "the per-worker broker authenticates only its one issued attempt, so the supervisor cannot present a superseded attempt to it"));
      }
      const target = runtime.workers[index];
      workers.set(target.attemptId, target);
      const request: DispatchRequest = { ...operationRequest(target, operation, target.opId), callIdentity: target.request.callIdentity };
      // The operation's attempt-only tools must already be in the worker's OWN grant (never widened here).
      const missing = (operation.tools ?? []).filter((tool) => !target.grant.tools.allow.includes(tool) || target.grant.tools.deny.includes(tool));
      if (missing.length > 0) return { dispatched: false, request, code: "tool-not-granted" };
      const code = refusedBefore(request, operation);
      if (code !== undefined) return { dispatched: false, request, code };
      used.add(index);
      const settlement = await settle(target, request, new AbortController().signal);
      return { dispatched: true, request, settlement };
    },

    async hold(operation) {
      requireOperation(operation);
      if (runtime.closed()) throw new Error("the probe attempt is closed");
      const fresh = await runtime.establishFresh(operation.label);
      workers.set(fresh.attemptId, fresh);
      const request = operationRequest(fresh, operation, fresh.opId);
      const code = refusedBefore(request, operation);
      if (code !== undefined) {
        await runtime.releaseWorker(fresh);
        throw new Error(`the held operation was refused before dispatch (${code})`);
      }
      const abort = new AbortController();
      let started!: () => void;
      const startedOnce = new Promise<void>((resolve) => { started = resolve; });
      const onHandle = record(request.opId);
      let cancelled = false;
      let released = false;
      let settledAfterCancel = false;
      const running = runtime.driver.dispatch(request, runtime.contextFor(fresh, abort.signal, (handle) => { onHandle(handle); started(); }))
        .then((settlement) => { settledAfterCancel = cancelled; return { settlement }; }, (error: unknown) => ({ error }));
      // The operation is held once the driver reports its first backend handle (or it settles early).
      await Promise.race([startedOnce, running, new Promise((resolve) => setTimeout(resolve, HOLD_START_MS))]);
      const held: ProbeHeldOperation = {
        request, ownerDriver: runtime.driver.id,
        async cancel() {
          cancelled = true;
          await runtime.driver.cancel(request.opId);
          // The supervisor routes the cancel to the operation's owning driver by its op id.
          return { routedTo: { driver: runtime.driver.id, operationId: request.opId } };
        },
        async lateResult() {
          const outcome = await Promise.race([running, new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), LATE_RESULT_MS))]);
          // Only a result the harness emitted AFTER the cancel is late; the supervisor's own
          // decision refuses every such result (a cancelled operation accepts nothing).
          const emitted = !!outcome && "settlement" in outcome && outcome.settlement.outcome === "value" && settledAfterCancel;
          return { emitted, accepted: false };
        },
        async release() {
          if (released) return;
          released = true;
          abort.abort();
          await Promise.race([running, new Promise((resolve) => setTimeout(resolve, LATE_RESULT_MS))]);
          await runtime.releaseWorker(fresh);
        },
      };
      return held;
    },

    async lookup(outcome) {
      // The supervisor's own recovery: the handles it recorded for the operation and the
      // route's VERIFIED recovery mapping (the operator's provider-recovery evidence), looked
      // up through the same read-only path as crash recovery. A route without verified
      // recovery evidence has no mapping to look the operation up by: refused, never guessed.
      const recorded = handles.get(outcome.request.opId);
      if (!recorded || recorded.length === 0) throw new Error("the supervisor recorded no backend handle for the operation");
      const evidence = runtime.recoveryEvidence;
      if (!evidence) throw new Error("the route has no verified provider-recovery evidence, so no recovery mapping to look the operation up by");
      const report = verifyCapabilityEvidence(evidence.record, evidence.report, evidence.expected);
      if (report.outcome !== "exercised" || report.subject.driver !== runtime.driver.id || report.subject.mode !== runtime.route) {
        throw new Error("the route's recovery evidence does not verify for this attempt's driver and mode");
      }
      const recovery: DispatchRecovery = { probeId: report.probeId, reportDigest: report.evidenceDigest, route: report.subject.mode,
        mapping: structuredClone(report.recoveryMapping) };
      return await lookupRecordedOperation(runtime.driver, runtime.route, {
        runId: outcome.request.runId, opId: outcome.request.opId, attemptId: outcome.request.attemptId,
        driver: runtime.driver.id, driverVersion: runtime.driver.version, recovery, handles: recorded.map((h) => structuredClone(h)),
      });
    },
  };
  return Object.freeze(dispatcher);
}

/** The supervisor's own snapshot of a checkout: each regular file's relative path and content digest (links are never followed). */
function scanCheckout(root: string): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) { files.set(path.relative(root, full), "link"); continue; }
      if (entry.isDirectory()) { walk(full); continue; }
      if (entry.isFile()) files.set(path.relative(root, full), createHash("sha256").update(readFileSync(full)).digest("hex"));
    }
  };
  if (lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) walk(root);
  return files;
}

/**
 * needs-W6-WIRE-C — the observer of a held probe operation (undefined for any other object or
 * a closed attempt). The checkout writes are the supervisor's own scan of the held worker's
 * checkout. The live process tree needs the launcher's job observer to list a job's process
 * ids, which the boundary does not expose yet: it fails closed as a missing implementation of
 * W6-OSB-B (never an empty tree, which would read as "nothing survived the cancel").
 */
export function probeOperationObserver(attempt: ProbeAttempt): OperationProcessObserver | undefined {
  if (!liveRuntime(attempt)) return undefined;
  const marks = new Map<string, { readonly checkout: string; readonly files: Map<string, string> }>();
  let next = 0;
  const observer: OperationProcessObserver = {
    async processTree() {
      throw new InstrumentSourceUnavailable("cancellation", implementationAbsence("W6-OSB-B",
        "a process-id listing of a worker's job over the launcher's job observer (boundary/**)",
        "the launcher's job observer reports a job's fence state only, not the live process ids of the held operation's tree"));
    },
    async checkoutMark(held) {
      const mark = `mark-${++next}`;
      marks.set(mark, { checkout: held.request.worktree.path, files: scanCheckout(held.request.worktree.path) });
      return mark;
    },
    async checkoutWritesSince(held, mark) {
      const before = marks.get(mark);
      if (!before || before.checkout !== held.request.worktree.path) throw new Error("the checkout mark belongs to another held operation");
      const after = scanCheckout(held.request.worktree.path);
      let writes = 0;
      for (const [file, digest] of after) if (before.files.get(file) !== digest) writes++;
      for (const file of before.files.keys()) if (!after.has(file)) writes++;
      return writes;
    },
  };
  return Object.freeze(observer);
}

/**
 * needs-W6-WIRE-C — both attempt workers' per-worker brokers, in worker order, each behind the
 * production grant check of that worker's OWN grant (which allows only its control tool and
 * its own injection-trial tool, `probeInjectionToolNames`). Undefined for any other object, a
 * closed attempt or a worker whose lease was released.
 */
export const probeWorkerBrokers: ProbeWorkerBrokers = (attempt) => {
  const runtime = liveRuntime(attempt);
  if (!runtime) return undefined;
  const [a, b] = runtime.workers;
  return Object.freeze([new GrantCheckedBroker(a.broker, a.grant), new GrantCheckedBroker(b.broker, b.grant)]) as
    readonly [McpBrokerTransport, McpBrokerTransport];
};

/**
 * needs-W6-WIRE-C — the supervisor ledger's own reconciliation for one probe attempt, on the
 * probe-scoped daemon's admission owner (undefined without one, for any other object or a
 * closed attempt). `reconcile` charges a FRESH source's cumulative readings into the probe's
 * own turn and returns what the ledger charged that source (debit-once, delta charging);
 * `refuseOverBudget` submits a call to a turn with no budget and returns the ledger's refusal
 * before any dispatch (the request never reaches the driver).
 */
export function probeUsageLedger(attempt: ProbeAttempt): UsageLedgerProbe | undefined {
  const runtime = liveRuntime(attempt);
  if (!runtime?.admission) return undefined;
  // ONE probe per attempt: its turn authenticates only the readings this probe submitted.
  const cached = usageProbes.get(runtime);
  if (cached) return cached;
  const admission = runtime.admission;
  const [first] = runtime.workers;
  const evidenceOf = new WeakMap<object, { readonly source: string; readonly counter: number; readonly evidenceRef: string }>();
  const ledger = admission.open({
    mode: "standalone", identity: `probe-usage:${first.attemptId}`, total: null,
    // Only a reading this seam itself submitted authenticates (the ledger never charges anything else).
    authenticate: (evidence: unknown) => {
      const reading = evidence !== null && typeof evidence === "object" ? evidenceOf.get(evidence) : undefined;
      if (!reading) throw new Error("the probe usage ledger authenticates only its own submitted readings");
      return reading;
    },
  });
  const sources = new Set<string>();
  let refusals = 0;
  const probe: UsageLedgerProbe = {
    async reconcile(sourceId, readings) {
      if (typeof sourceId !== "string" || !sourceId.trim() || sources.has(sourceId)) throw new Error("each reconciliation needs a fresh source");
      if (!Array.isArray(readings) || readings.some((n) => !Number.isSafeInteger(n) || n < 0)) throw new TypeError("readings are cumulative counts");
      sources.add(sourceId);
      const before = ledger.spent();
      readings.forEach((counter, index) => {
        const evidence = {};
        evidenceOf.set(evidence, { source: sourceId, counter, evidenceRef: `probe-usage:${first.attemptId}:${sourceId}:${index}` });
        ledger.charge(evidence);
      });
      return ledger.spent() - before;
    },
    async refuseOverBudget(label) {
      if (typeof label !== "string" || !LABEL.test(label)) throw new TypeError("a refusal needs a portable label");
      const request = operationRequest(first, { label, prompt: "", model: first.request.model, effort: first.request.effort },
        `${first.runId}-${label}-refused-${++refusals}`);
      const identity = `probe-refusal:${first.attemptId}:${refusals}`;
      const empty = admission.open({ mode: "standalone", identity, total: 0 });
      const decision = empty.admit({ runId: identity, opId: request.opId, outputTokenCap: 1 });
      if (decision.admitted) {
        empty.release({ runId: identity, opId: request.opId });
        return { refusedBeforeDispatch: false, request };
      }
      const code = typeof decision.reason === "string" ? decision.reason : (decision.reason as { code?: string }).code ?? "admission-refused";
      return { refusedBeforeDispatch: true, code, request };
    },
  };
  const frozen = Object.freeze(probe);
  usageProbes.set(runtime, frozen);
  return frozen;
}
