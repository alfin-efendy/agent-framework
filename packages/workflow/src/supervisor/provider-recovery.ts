// The provider-acceptance half of crash recovery through the live dispatch (spec 3.1,
// 6.1, 7.3; fixture F41; plan phase-1-wave-6-7 section 1.1 item 8 (i)).
//
// For a confined dispatch the supervisor selects the route, then, BEFORE the worker is
// established or the driver called:
//
//   - with the route's VERIFIED probe evidence (the operator's GATE-2 capability record
//     and linked probe report for exactly this route) it calls `prepareOperationRecovery`
//     over a tagged per-operation journal (`runs/<id>/operations/<opId>/journal.jsonl`):
//     the evidence is verified against the selected driver, version, route, model and
//     the step's enforcement minima, the dispatch is persisted with its recovery mapping
//     (and a pre-assigned provider key when the route proved one), and the returned
//     backend-handle callback checkpoints every locator the driver reports, durably and
//     only when it is bound to the route's mapping. Evidence that does not verify refuses
//     the dispatch (typed, zero dispatch) rather than running without a recovery plan;
//   - without such evidence the route is unprobed: the dispatch proceeds (a checkout-only
//     effect is still recoverable through section 7.3), and the plan honestly records
//     its prerequisite — the route's GATE-2 probe leg — never a pass.
//
// On resume, a pending operation with a plan is looked up READ-ONLY on the recorded
// route (`lookupRecordedOperation`): the original acceptance is located by key or
// operation handle, a session-only or ambiguous lookup stays ambiguous, and nothing is
// ever submitted again. The outcome is recorded durably; provider acceptance and local
// commit publication are recovered separately.

import { closeSync, existsSync, fsyncSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { createRunScopedDirectory } from "./registry-root.ts";
import { createHash } from "node:crypto";
import * as path from "node:path";
import { makeErrorEnvelope } from "@afw/mcp-kit";
import type { JournalRecord } from "@afw/schemas";
import type { Redactor } from "@afw/compaction";
import { ControlError } from "../contracts/control-error.ts";
import type { BackendHandle } from "../contracts/backend-handle.ts";
import { Journal } from "../journal/journal.ts";
import { effectIdentity, logicalCallIdentity, type LogicalPosition } from "../journal/identities.ts";
import { lookupRecordedOperation, prepareOperationRecovery, readOperationLookup } from "../drivers/operation-recovery.ts";
import type { Grant } from "../permissions/grant.ts";
import type { AgentDriver, DispatchRequest, OutputSource } from "../drivers/types.ts";
import type { RouteRecoveryEvidence } from "./confined-dispatch.ts";

const FORMAT = "afw-journal/phase-1" as const;

/** The durable recovery plan of one dispatched operation. */
export interface ProviderRecoveryStatus {
  readonly opId: string;
  readonly attemptId: string;
  readonly driver: string;
  readonly driverVersion: string;
  readonly route: string;
  /** `prepared`: a verified probe report bound the plan; `prerequisite`: the route is unprobed. */
  readonly state: "prepared" | "prerequisite";
  readonly probeId?: string;
  readonly reportDigest?: string;
  /** Whether a provider idempotency key was pre-assigned and persisted before dispatch. */
  readonly providerKey?: boolean;
  /** The missing prerequisite of an unprobed route: its GATE-2 probe leg. */
  readonly prerequisite?: string;
}

/** The outcome of the read-only provider lookup at resume. */
export interface ProviderLookupOutcome {
  readonly opId: string;
  readonly status: "unique" | "missing" | "ambiguous" | "prerequisite" | "failed";
  readonly acceptanceId?: string;
  readonly state?: "pending" | "settled";
  readonly reason?: string;
}

/** The prepared plan the dispatch path consumes. */
export type ProviderRecoveryPlan =
  | { readonly kind: "prepared"; readonly requestKey?: string; onBackendHandle(handle: BackendHandle): void }
  | { readonly kind: "prerequisite"; readonly prerequisite: string };

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function writeDurable(filePath: string, value: unknown): void {
  createRunScopedDirectory(path.dirname(filePath));
  const fd = openSync(filePath, "w");
  try {
    writeFileSync(fd, JSON.stringify(value));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function readJson<T>(filePath: string): T | undefined {
  if (!existsSync(filePath)) return undefined;
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function operationDir(runDir: string, opId: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(opId)) throw new Error("Invalid operation id");
  return path.join(runDir, "operations", opId);
}

/** The tagged per-operation provider-recovery journal of one op. */
export function operationJournalPath(runDir: string, opId: string): string {
  return path.join(operationDir(runDir, opId), "journal.jsonl");
}

/** The GATE-2 probe leg an unprobed route needs (the honest prerequisite of its live half). */
export function routeProbePrerequisite(driverId: string, route: string): string {
  return `probe:${driverId}/${route}`;
}

/** Everything the plan binds from the live dispatch. */
export interface ProviderRecoveryInput {
  readonly runDir: string;
  readonly runId: string;
  readonly position: LogicalPosition;
  readonly driver: AgentDriver;
  readonly request: DispatchRequest;
  /** The selected confined route (the probed subject's mode). */
  readonly route: string;
  readonly stepGrant: Grant;
  readonly outputSource: OutputSource;
  readonly deadlineAt: number;
  readonly evidence: RouteRecoveryEvidence | undefined;
  readonly redactor: Redactor;
  readonly capabilityDigest: string;
  readonly entrypoint: string;
}

/**
 * Prepare the provider-recovery plan of one confined dispatch (see the module header).
 * Throws a typed `provider-recovery-unverified` refusal when the supplied evidence does
 * not verify for the selected driver, version, route, model and enforcement minima.
 */
export function prepareProviderRecovery(input: ProviderRecoveryInput): ProviderRecoveryPlan {
  const { runDir, runId, driver, request, route, stepGrant } = input;
  const statusFile = path.join(operationDir(runDir, request.opId), "status.json");
  const base = { opId: request.opId, attemptId: request.attemptId, driver: driver.id, driverVersion: driver.version, route };
  if (!input.evidence) {
    const prerequisite = routeProbePrerequisite(driver.id, route);
    writeDurable(statusFile, { ...base, state: "prerequisite", prerequisite } satisfies ProviderRecoveryStatus);
    return { kind: "prerequisite", prerequisite };
  }
  const file = operationJournalPath(runDir, request.opId);
  if (existsSync(file)) throw new Error("The operation already holds a provider-recovery plan");
  // The operation journal self-locks its own directory, which must exist first.
  createRunScopedDirectory(path.dirname(file));
  const journal = new Journal(file, undefined, undefined, input.redactor);
  const argsIdentity = "sha-256:" + createHash("sha256").update(JSON.stringify({})).digest("hex");
  const dispatch = {
    format: FORMAT, kind: "dispatch" as const, runId, opId: request.opId, attemptId: request.attemptId,
    callIdentity: logicalCallIdentity(input.position), effectIdentity: effectIdentity(runId, input.position, 0),
    driver: driver.id, driverVersion: driver.version, route, model: request.model, effort: request.effort, prompt: request.prompt,
    options: request.schema === undefined ? {} : { schema: request.schema }, attachments: [],
    worktree: { path: request.worktree.path, owner: runId, baseCommit: request.worktree.baseCommit },
    resolvedGrant: stepGrant, outputSource: input.outputSource, deadlineAt: input.deadlineAt, admissionOrder: 0,
  } as unknown as Parameters<typeof prepareOperationRecovery>[5];
  let prepared: ReturnType<typeof prepareOperationRecovery>;
  try {
    journal.appendSync({
      format: FORMAT, kind: "run-open", runId,
      script: { id: input.entrypoint, hash: "sha-256:" + sha256(request.prompt) },
      args: {}, argsIdentity, callerGrant: stepGrant, projectPolicy: stepGrant, resolvedGrant: stepGrant,
      runCapabilityDigest: input.capabilityDigest,
    } as unknown as JournalRecord);
    prepared = prepareOperationRecovery(driver, input.evidence.record as never, input.evidence.report as never,
      input.evidence.expected as never, argsIdentity, dispatch, journal);
  } catch (error) {
    throw new ControlError(makeErrorEnvelope({
      code: "provider-recovery-unverified",
      message: `the route ${route} of driver "${driver.id}" has probe evidence that does not verify for this dispatch: ` +
        (error instanceof Error ? error.message : String(error)),
      remediation: "supply the verified GATE-2 probe report of exactly this driver, version, route and model, " +
        "whose observed enforcement meets the step's minima; the dispatch is refused rather than run without its recovery plan",
      retriable: false,
      details: { route, driver: driver.id },
    }));
  }
  const rows = journal.readAll();
  const recorded = rows.find((row) => row.kind === "dispatch" && "format" in row);
  const recovery = recorded?.kind === "dispatch" && "format" in recorded ? recorded.recovery : undefined;
  writeDurable(statusFile, {
    ...base, state: "prepared", providerKey: prepared.requestKey !== undefined,
    ...(recovery ? { probeId: recovery.probeId, reportDigest: recovery.reportDigest } : {}),
  } satisfies ProviderRecoveryStatus);
  return {
    kind: "prepared",
    ...(prepared.requestKey !== undefined ? { requestKey: prepared.requestKey } : {}),
    onBackendHandle: (handle) => prepared.onBackendHandle(handle),
  };
}

/** The durable plan and the last resume lookup of one op, if any. */
export function providerRecoveryOf(runDir: string, opId: string):
    { readonly plan?: ProviderRecoveryStatus; readonly lookup?: ProviderLookupOutcome } {
  let dir: string;
  try { dir = operationDir(runDir, opId); } catch { return {}; }
  const plan = readJson<ProviderRecoveryStatus>(path.join(dir, "status.json"));
  const lookup = readJson<ProviderLookupOutcome>(path.join(dir, "lookup.json"));
  return { ...(plan?.opId === opId ? { plan } : {}), ...(lookup?.opId === opId ? { lookup } : {}) };
}

/**
 * The read-only provider lookup of a pending operation at resume. `undefined` when the
 * operation has no recovery plan. Never submits anything; the outcome is recorded.
 */
export async function lookupProviderOperation(input: {
  readonly runDir: string;
  readonly runId: string;
  readonly opId: string;
  readonly driver: AgentDriver | undefined;
  readonly redactor: Redactor;
}): Promise<ProviderLookupOutcome | undefined> {
  const { plan } = providerRecoveryOf(input.runDir, input.opId);
  if (!plan) return undefined;
  let outcome: ProviderLookupOutcome;
  if (plan.state === "prerequisite") {
    outcome = { opId: input.opId, status: "prerequisite", reason: plan.prerequisite ?? routeProbePrerequisite(plan.driver, plan.route) };
  } else {
    try {
      const records = new Journal(operationJournalPath(input.runDir, input.opId), undefined, undefined, input.redactor).readAll();
      const lookup = readOperationLookup(records, { runId: input.runId, opId: input.opId, attemptId: plan.attemptId });
      if (!input.driver) throw new Error(`the recorded driver "${plan.driver}" is not registered`);
      const found = await lookupRecordedOperation(input.driver, plan.route, lookup);
      outcome = found.status === "unique"
        ? { opId: input.opId, status: "unique", acceptanceId: found.acceptanceId, state: found.state }
        : { opId: input.opId, status: found.status };
    } catch (error) {
      outcome = { opId: input.opId, status: "failed", reason: error instanceof Error ? error.message : String(error) };
    }
  }
  try {
    writeDurable(path.join(operationDir(input.runDir, input.opId), "lookup.json"), outcome);
  } catch { /* the outcome still decides this resume */ }
  return outcome;
}

/** The blocked-reconciliation reason a pending operation's provider lookup yields (never a redispatch). */
export function providerLookupReason(outcome: ProviderLookupOutcome): string {
  switch (outcome.status) {
    case "unique":
      return `provider recovery located the original operation ${outcome.acceptanceId} (${outcome.state}); ` +
        "the pending operation is held for reconciliation with zero redispatch";
    case "missing":
      return "provider recovery found no accepted operation for the recorded key or handle; blocked with zero redispatch";
    case "ambiguous":
      return "provider recovery is ambiguous (no operation-bound key or handle); blocked with zero redispatch";
    case "prerequisite":
      return `provider recovery requires ${outcome.reason}; blocked with zero redispatch`;
    default:
      return `provider recovery failed: ${outcome.reason ?? "unknown"}; blocked with zero redispatch`;
  }
}
