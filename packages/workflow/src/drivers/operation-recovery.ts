import { randomUUID } from "node:crypto";
import { verifyCapabilityEvidence, type JournalRecord } from "@afw/schemas";
import {
  hasOperationRecovery, hasProviderKey, matchesBackendHandle, permitsCheckpoint, type BackendHandle, type DispatchRecovery,
  type OperationBinding, type OperationLookup, type OperationLookupResult,
} from "../contracts/backend-handle.ts";
import type { JournalWriter } from "../contracts/journal-writer.ts";
import { enforcementMeetsAll } from "../permissions/grant.ts";
import { dispatchInputDigest } from "../journal/input-digest.ts";
import type { AgentDriver } from "./types.ts";

type Evidence = Parameters<typeof verifyCapabilityEvidence>;

/** The supervisor calls this after selecting the route and before its guarded dispatch.
 * The durable writer holds the run lock and validates the tagged operation record. */
export function prepareOperationRecovery(
  driver: Pick<AgentDriver, "id" | "version" | "lookupOperation">,
  record: Evidence[0],
  artifact: Evidence[1],
  expected: NonNullable<Evidence[2]>,
  argsIdentity: string,
  dispatch: Omit<Extract<JournalRecord, { kind: "dispatch"; format: "afw-journal/phase-1" }>, "recovery" | "inputDigest">,
  writer: JournalWriter,
) {
  const report = verifyCapabilityEvidence(record, artifact, expected);
  if (report.outcome !== "exercised" || report.subject.driver !== driver.id ||
      dispatch.driver !== driver.id || report.subject.adapterVersion !== driver.version ||
      dispatch.driverVersion !== driver.version || dispatch.model !== report.subject.model || dispatch.route !== report.subject.mode) {
    throw new Error("Recovery evidence does not match the selected driver and dispatch");
  }
  const observed = report.dimensions.enforcement;
  if (!enforcementMeetsAll(observed.state === "observed" ? observed.value : undefined, dispatch.resolvedGrant.enforcement)) {
    throw new Error("The selected route does not meet the required enforcement");
  }
  const mapping = structuredClone(report.recoveryMapping);
  if ((hasProviderKey(mapping) || hasOperationRecovery(mapping)) && !driver.lookupOperation) {
    throw new Error("The selected driver has no operation lookup");
  }
  const recovery: DispatchRecovery = {
    probeId: report.probeId, reportDigest: report.evidenceDigest, route: report.subject.mode, mapping,
    ...(hasProviderKey(mapping) ? { requestKey: randomUUID() } : {}),
  };
  const binding = { runId: dispatch.runId, opId: dispatch.opId, attemptId: dispatch.attemptId };
  const inputDigest = dispatchInputDigest(argsIdentity, { ...dispatch, recovery });
  writer.append({ ...dispatch, recovery, inputDigest,
    ...(dispatch.assignment ? { assignment: { ...dispatch.assignment, inputDigest } } : {}) });
  return {
    requestKey: recovery.requestKey,
    onBackendHandle(handle: BackendHandle) {
      if (!permitsCheckpoint(driver.id, dispatch.route, mapping, handle)) throw new Error("Backend handle differs from the selected route");
      writer.append({ kind: "handle-checkpoint", format: dispatch.format, ...binding, backendHandle: handle });
    },
  };
}

/** Read a takeover request from the validated durable journal under its run lock. */
export function readOperationLookup(records: readonly JournalRecord[], binding: OperationBinding): OperationLookup {
  const matches = (row: OperationBinding) => row.runId === binding.runId && row.opId === binding.opId && row.attemptId === binding.attemptId;
  const dispatches = records.filter(row => row.kind === "dispatch" && "format" in row && matches(row));
  const dispatch = dispatches[0];
  if (dispatches.length !== 1 || !dispatch || !("recovery" in dispatch) || !dispatch.recovery) {
    throw new Error("No durable recovery plan for this attempt");
  }
  const handles = records.flatMap(row => row.kind === "handle-checkpoint" && matches(row) ? [row.backendHandle] : []);
  return { ...binding, driver: dispatch.driver, driverVersion: dispatch.driverVersion, recovery: dispatch.recovery, handles };
}

/** Reattachment is read-only. Session-level evidence and unsupported lookup stay ambiguous. */
export async function lookupRecordedOperation(
  driver: Pick<AgentDriver, "id" | "version" | "lookupOperation">, route: string, operation: OperationLookup,
): Promise<OperationLookupResult> {
  if (driver.id !== operation.driver || driver.version !== operation.driverVersion || route !== operation.recovery.route) {
    throw new Error("Operation lookup route differs from the original dispatch");
  }
  const { mapping, requestKey } = operation.recovery;
  if (operation.handles.some(handle => !permitsCheckpoint(driver.id, route, mapping, handle))) throw new Error("Unbound backend handle");
  const byKey = Boolean(requestKey && hasProviderKey(mapping));
  const byHandle = hasOperationRecovery(mapping) && operation.handles.some(handle => matchesBackendHandle(mapping, handle));
  if ((!byKey && !byHandle) || !driver.lookupOperation) return { status: "ambiguous" };
  const result = await driver.lookupOperation(operation);
  if (result.status === "unique" && !result.acceptanceId.trim()) throw new Error("Missing provider acceptance identity");
  return result;
}
