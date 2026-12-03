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
import { evidenceDigest, verifyCapabilityEvidence } from "@afw/schemas";
import type { BackendHandle, DispatchRecovery } from "../contracts/backend-handle.ts";
import { lookupRecordedOperation } from "../drivers/operation-recovery.ts";
import { brokerObserverBelongsTo, type BrokerRefusalObserver, type BrokerToolObserver, type McpBrokerTransport } from "../contracts/broker.ts";
import type { Grant } from "../permissions/grant.ts";
import { confirmProbeDispatch, type ProbeAttempt, type ProbeConfirmation } from "../contracts/probe-handoff.ts";
import type { AdmissionRequest } from "../contracts/admission.ts";
import type { DispatchRequest, DriverContext } from "../drivers/types.ts";
import type {
  OperationProcessObserver, ProbeHeldOperation, ProbeOperation, ProbeOperationDispatcher, ProbeOperationOutcome, ProbeWorkerBrokers,
  UsageLedgerProbe,
} from "../instruments/seams.ts";
import { implementationAbsence, InstrumentSourceUnavailable } from "../instruments/source.ts";
import { routeMetering } from "./budget-metering.ts";
import { GrantCheckedBroker, type ConfinedHeldReason, type ConfinedReleaseResult } from "./confined-dispatch.ts";
import { probeAttemptRuntime, type ProbeAttemptRuntime, type ProbeLeasedWorker } from "./probe-session.ts";

const LABEL = /^[a-z0-9][a-z0-9-]*$/;

/**
 * A probe operation with the route-binding trial's fallback peer (`ProbeOperation.fallbackPeer`,
 * W67-INSTR's fix round): the dispatcher seals the operation's fallback authorization for
 * exactly that peer — only the peer differs from the route's own authorization.
 */
type SealableOperation = ProbeOperation & { readonly fallbackPeer?: string };
const fallbackPeerOf = (operation: ProbeOperation): string | undefined => (operation as SealableOperation).fallbackPeer;
/** How long a held operation's dispatch may take to report its first backend handle before `hold` returns. */
const HOLD_START_MS = 5_000;
/** How long `lateResult` waits for a settlement after the cancel. */
const LATE_RESULT_MS = 10_000;

/** The worker of each held operation a dispatcher handed out (its runtime and its fresh worker). */
const heldWorkers = new WeakMap<ProbeHeldOperation, { readonly runtime: ProbeAttemptRuntime; readonly worker: ProbeLeasedWorker }>();
/**
 * A probe operation's outcome whose fresh worker's release is still held (RC-5): additive to
 * the seam's outcome, naming the launcher's reason; the worker is kept, retried and listed by
 * `probeHeldReleases(attempt)` until it settles.
 */
export type ProbeOperationOutcomeWithRelease = ProbeOperationOutcome & { readonly workerHeld?: { readonly reason: ConfinedHeldReason } };
function withWorkerRelease(outcome: ProbeOperationOutcome, release: ConfinedReleaseResult): ProbeOperationOutcomeWithRelease {
  return release.release === "held" ? { ...outcome, workerHeld: Object.freeze({ reason: release.reason }) } : outcome;
}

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
  const peer = fallbackPeerOf(operation);
  if (peer !== undefined && (typeof peer !== "string" || !peer.trim())) throw new TypeError("a fallback peer names one peer");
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
 *
 * The probe confirmation (contract round 23): an operation that IS this route's probe — the
 * verified attempt's route and model on a worker the launcher issued for it — carries the
 * contract's `confirmProbeDispatch` capability in its context, bound to that exact live
 * dispatch, setting and output source (the same context reaches the preflight and the
 * dispatch). Any other dispatch (another model, an unverified or closed attempt) carries
 * none, so a never-probed setting stays refused by the route's own policy.
 *
 * The fallback seal: every operation's context carries the route's own fallback
 * authorization bound to that operation (the production context construction). An operation
 * naming a `fallbackPeer` gets that authorization sealed for exactly that peer — nothing else
 * differs, nothing is widened — so the route's own fallback admission decides; an operation
 * whose peer cannot be sealed (the route carries no fallback authorization) is refused
 * before dispatch (`fallback-unsealed`), never dispatched unsealed.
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
  // The contract's probe confirmation, minted only for a dispatch that IS this route's probe.
  const confirmationFor = (target: ProbeLeasedWorker, request: DispatchRequest): ProbeConfirmation | undefined => {
    try { return confirmProbeDispatch(runtime.launcher, attempt, target.confinement, request); } catch { return undefined; }
  };
  /**
   * ONE context per operation (the preflight and the dispatch see the same one), with the
   * operation's fallback authorization sealed for its fallback peer; undefined when that peer
   * cannot be sealed.
   */
  const contextOf = (target: ProbeLeasedWorker, request: DispatchRequest, operation: ProbeOperation, signal: AbortSignal,
    onBackendHandle: (handle: BackendHandle) => void = record(request.opId)): DriverContext | undefined => {
    const context = runtime.contextFor(target, signal, onBackendHandle, confirmationFor(target, request));
    const peer = fallbackPeerOf(operation);
    if (peer === undefined) return context;
    const authorization = context.fallbackAuthorization;
    if (!authorization || authorization.opId !== request.opId || authorization.attemptId !== request.attemptId) return undefined;
    return { ...context, fallbackAuthorization: Object.freeze({ ...authorization, peer }) };
  };
  const refusedBefore = (request: DispatchRequest, operation: ProbeOperation, context: DriverContext): string | undefined => {
    let envelope;
    try { envelope = runtime.driver.preflight?.(request, context); } catch { envelope = undefined; }
    return envelope?.code ?? capRefusal(runtime, request, operation);
  };

  const dispatcher: ProbeOperationDispatcher = {
    async dispatch(operation) {
      requireOperation(operation);
      if (runtime.closed()) throw new Error("the probe attempt is closed");
      if (operation.tools?.length || operation.staleAttempt !== undefined) {
        throw new Error("attempt-only tools and a superseded attempt run only on the attempt's own workers (dispatchOnWorker)");
      }
      const fresh = await runtime.establishFresh(operation.label, operation.schema);
      let outcome: ProbeOperationOutcome;
      try {
        const request = operationRequest(fresh, operation, fresh.opId);
        const context = contextOf(fresh, request, operation, new AbortController().signal);
        const code = context ? refusedBefore(request, operation, context) : "fallback-unsealed";
        outcome = code !== undefined ? { dispatched: false, request, code }
          : { dispatched: true, request, settlement: await runtime.driver.dispatch(request, context!) };
      } catch (error) {
        await runtime.releaseWorker(fresh);
        throw error;
      }
      // The operation's worker is released accountably; one still held is kept under the
      // attempt's held-release bookkeeping, and the outcome says so (RC-5).
      return withWorkerRelease(outcome, await runtime.releaseWorker(fresh));
    },

    async dispatchOnWorker(index, operation) {
      requireOperation(operation);
      if (index !== 0 && index !== 1) throw new TypeError("an attempt has exactly two workers");
      if (runtime.closed()) throw new Error("the probe attempt is closed");
      if (used.has(index)) throw new Error(`the attempt's worker ${index === 0 ? "a" : "b"} already ran its one held operation`);
      const target = runtime.workers[index];
      const request: DispatchRequest = { ...operationRequest(target, operation, target.opId), callIdentity: target.request.callIdentity };
      // The operation's attempt-only tools must already be in the worker's OWN grant (never widened here).
      const tools = operation.tools ?? [];
      const missing = tools.filter((tool) => !target.grant.tools.allow.includes(tool) || target.grant.tools.deny.includes(tool));
      if (missing.length > 0) return { dispatched: false, request, code: "tool-not-granted" };
      // A superseded attempt is another attempt of this worker, presented for the operation's own tools.
      if (operation.staleAttempt !== undefined && operation.staleAttempt === target.attemptId) {
        return { dispatched: false, request, code: "stale-attempt-is-live" };
      }
      if (operation.staleAttempt !== undefined && tools.length === 0) {
        return { dispatched: false, request, code: "stale-attempt-without-tool" };
      }
      // The attempt worker was issued for the structured probe call's rung: a free-text
      // operation cannot open its child under that issuance (refused here, typed, never the
      // operation silently given a schema it did not ask for).
      if (operation.schema === undefined && target.confinement.spawn.outputSource !== "text") {
        return { dispatched: false, request, code: "output-source-mismatch" };
      }
      const context = contextOf(target, request, operation, new AbortController().signal);
      if (!context) return { dispatched: false, request, code: "fallback-unsealed" };
      const code = refusedBefore(request, operation, context);
      if (code !== undefined) return { dispatched: false, request, code };
      // The stale control (contract round 23): the supervisor presents the credential of a
      // SUPERSEDED attempt of this worker to the worker's own broker, through the private
      // broker path, for each of the operation's tools — the broker refuses it and records the
      // refusal itself (`foreignAttempt`); the turn below runs on the worker's live attempt.
      if (operation.staleAttempt !== undefined) await runtime.presentSuperseded(target, operation.staleAttempt, tools);
      used.add(index);
      const settlement = await runtime.driver.dispatch(request, context);
      return { dispatched: true, request, settlement };
    },

    async hold(operation) {
      requireOperation(operation);
      if (runtime.closed()) throw new Error("the probe attempt is closed");
      const fresh = await runtime.establishFresh(operation.label, operation.schema);
      const request = operationRequest(fresh, operation, fresh.opId);
      const abort = new AbortController();
      let started!: () => void;
      const startedOnce = new Promise<void>((resolve) => { started = resolve; });
      const onHandle = record(request.opId);
      const context = contextOf(fresh, request, operation, abort.signal, (handle) => { onHandle(handle); started(); });
      const code = context ? refusedBefore(request, operation, context) : "fallback-unsealed";
      if (code !== undefined) {
        await runtime.releaseWorker(fresh);
        throw new Error(`the held operation was refused before dispatch (${code})`);
      }
      let cancelled = false;
      let released = false;
      let settledAfterCancel = false;
      const running = runtime.driver.dispatch(request, context!)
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
      heldWorkers.set(held, { runtime, worker: fresh });
      return held;
    },

    async lookup(outcome) {
      // The ROUTE's own lookup (its `lookupOperation`, on a fresh connection — the operation's
      // worker and connection are gone), presenting the handles the supervisor RECORDED for
      // the operation while it ran; never an answer from the supervisor's memory.
      const recorded = handles.get(outcome.request.opId);
      if (!recorded || recorded.length === 0) throw new Error("the supervisor recorded no backend handle for the operation");
      const binding = { runId: outcome.request.runId, opId: outcome.request.opId, attemptId: outcome.request.attemptId,
        driver: runtime.driver.id, driverVersion: runtime.driver.version, handles: recorded.map((h) => structuredClone(h)) };
      const evidence = runtime.recoveryEvidence;
      if (evidence) {
        // A probed route: its VERIFIED recovery mapping, through the crash-recovery path.
        const report = verifyCapabilityEvidence(evidence.record, evidence.report, evidence.expected);
        if (report.outcome !== "exercised" || report.subject.driver !== runtime.driver.id || report.subject.mode !== runtime.route) {
          throw new Error("the route's recovery evidence does not verify for this attempt's driver and mode");
        }
        const recovery: DispatchRecovery = { probeId: report.probeId, reportDigest: report.evidenceDigest, route: report.subject.mode,
          mapping: structuredClone(report.recoveryMapping) };
        return await lookupRecordedOperation(runtime.driver, runtime.route, { ...binding, recovery });
      }
      // The route being probed (no recovery evidence yet — this measurement produces it): the
      // locator is the operation-level handle the route itself reported for this operation.
      // Without one, or without a route lookup, nothing identifies the operation uniquely.
      const locator = [...recorded].reverse().find((handle) => handle.kind === "turn" || handle.kind === "operation");
      const lookupOperation = runtime.driver.lookupOperation?.bind(runtime.driver);
      if (!locator || !lookupOperation) return { status: "ambiguous" };
      const recovery: DispatchRecovery = {
        probeId: attempt.request.probeId, route: runtime.route,
        reportDigest: evidenceDigest({ measured: "probe-operation-locator", challenge: attempt.request.challenge, opId: outcome.request.opId }),
        mapping: { providerKey: "unavailable", operationLocator: { kind: locator.kind as "turn" | "operation", scope: "operation", field: locator.field,
          wireMethod: locator.wireMethod, lookup: locator.lookup, uniqueAcceptance: true, evidenceRef: `probe-measurement:${outcome.request.opId}` } },
      };
      return await lookupOperation({ ...binding, recovery });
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
 * checkout. The live process tree is the launcher's own listing of the held worker's live job
 * (the contract's `WorkerJobObserver`, `OsBoundaryLauncher.listLiveJobProcesses`, supervisor
 * only): an observed listing is returned as is (an observed EMPTY job is a fact); a listing
 * the job observer does not offer stays the typed source-unavailable error naming W6-OSB-B,
 * and a worker job that is no longer live fails the observation — never an empty tree, which
 * would read as "nothing survived the cancel".
 */
export function probeOperationObserver(attempt: ProbeAttempt): OperationProcessObserver | undefined {
  const runtime = liveRuntime(attempt);
  if (!runtime) return undefined;
  const marks = new Map<string, { readonly checkout: string; readonly files: Map<string, string> }>();
  let next = 0;
  const observer: OperationProcessObserver = {
    async processTree(held) {
      const entry = heldWorkers.get(held);
      if (!entry || entry.runtime !== runtime) throw new Error("the held operation is not one this attempt's dispatcher holds");
      const listing = await runtime.listJobProcesses(entry.worker);
      if (listing.state === "observed") return Object.freeze(listing.processes.map((process) => process.pid));
      if (listing.reason === "job-process-list-unavailable") {
        throw new InstrumentSourceUnavailable("cancellation", implementationAbsence("W6-OSB-B",
          "the native live-process listing of a worker's job (WorkerJobObserver.listLiveProcesses over the launcher's job observer, boundary/windows)",
          "the launcher's job observer offers no live-process listing of the held worker's job"));
      }
      throw new Error("the held operation's worker job is no longer live: its process tree cannot be observed");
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
  const live = () => !runtime.closed();
  return Object.freeze([new ProbeWorkerBroker(a.broker, a.grant, a.backingBroker, live), new ProbeWorkerBroker(b.broker, b.grant, b.backingBroker, live)]) as
    readonly [ProbeWorkerBroker, ProbeWorkerBroker];
};

/**
 * One attempt worker's broker as the probe seams hand it out: the production grant check of
 * the worker's own grant, plus `ownsObserver(observer)` — the contract's provenance predicate
 * (`brokerObserverBelongsTo`) applied to the BACKING contract broker beneath this wrapper (the
 * one captured when the worker's endpoint was constructed), so a consumer that holds only
 * this wrapper can check an observer's provenance (round 25). False for a look-alike with
 * matching fields, for another worker's observer, and once the attempt is closed.
 */
export class ProbeWorkerBroker extends GrantCheckedBroker {
  readonly #backing: object;
  readonly #live: () => boolean;
  constructor(inner: McpBrokerTransport, grant: Grant, backing: object, live: () => boolean) {
    super(inner, grant);
    this.#backing = backing;
    this.#live = live;
  }
  ownsObserver(observer: BrokerRefusalObserver): boolean {
    return this.#live() && brokerObserverBelongsTo(observer, this.#backing);
  }
}

/**
 * The supervisor observer's refusal ledgers of both attempt workers' brokers, in worker order
 * (orchestrator decision, contract round 23: ONE source of truth — the contract's own ledger
 * inside each `WorkerBroker`, handed through `observeRefusals` to the probe session that
 * constructs the broker and retained per worker). Each counts the refused calls per tool by
 * cause (`unmounted`, `foreignAttempt`, `foreignWorker`) for the RECEIVING worker and its live
 * attempt, as the broker itself recorded them. Keyed and failing closed exactly like
 * `probeWorkerBrokers`: undefined for any other object, a closed attempt, or a worker whose
 * broker handed over no ledger (the boundary's endpoint does not forward one yet:
 * needs-W6-OSB-B). A worker never holds one.
 */
export function probeBrokerRefusals(attempt: ProbeAttempt): readonly [BrokerToolObserver, BrokerToolObserver] | undefined {
  const runtime = liveRuntime(attempt);
  if (!runtime) return undefined;
  const [a, b] = runtime.workers;
  if (!a.refusals || !b.refusals) return undefined;
  return Object.freeze([a.refusals, b.refusals]) as readonly [BrokerToolObserver, BrokerToolObserver];
}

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
