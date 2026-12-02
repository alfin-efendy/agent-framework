// The narrowed-grant RECEIVER mechanism (spec 7.6 acceptance; plan phase-1-wave-6-7
// section 6, `narrowed-grant-receiver`): a `real` leg that runs today.
//
// Every check goes through the production daemon's own receiver — its authenticated
// IPC control server, the surface the CLI and the library both use — against a
// WRITABLE project policy, so a read-only outcome can only come from the
// receiver-derived ceiling. The operator's recording driver is pre-registered through
// trusted service configuration (never a client request) and observes, independently
// of the receiver's verdict, how often it was dispatched, with which effective grant,
// and whether a write landed.
//
//   attested-read-only               a host-attested read-only ceiling: the read runs read-only
//   attested-write-denied            a write request on that connection is a raise: refused, zero dispatch
//   no-evidence                      a same-user connection without evidence: grant-evidence-missing, zero dispatch
//   enforced-endpoint                a receiver-configured, independently enforced read-only endpoint: the read runs
//   enforced-endpoint-write-denied   a write request on it is a raise: ceiling-raise-rejected, zero dispatch
//   conflicting-minima               tool-policy and os-sandbox minima from the ceiling and the step, either
//                                    way round: the strongest is retained and the step refused
//   tool-only-vs-os-minimum          a route attesting tool-policy against an os-sandbox minimum: refused
//   tool-policy-minimum-admitted     the positive control: a tool-policy minimum on the same route dispatches
//   untested-claim                   a minimum on a permission the route never observed: refused
//
// The matching observed OS denial that admits an OS-required step is the separate
// `narrowed-grant-os-denial` leg (it needs the provisioned launcher).

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import {
  fakeTemplate, readOnlyGrant, workspaceWriteGrant,
  type AgentDriver, type CancelResult, type DispatchRequest, type DriverContext, type Grant, type Settlement, type WorkflowDaemon,
} from "@afw/workflow";
import type { CapabilityRecord } from "@afw/schemas";
import { RECEIVER_FORMAT, type ReceiverCheck, type ReceiverRecord, type RecordSource } from "./records.ts";

/** The public driver id the operator's recording reader is registered behind. */
export const RECEIVER_DRIVER_ID = "claude-cli";
/** The host integration the receiver attests a read-only ceiling for. */
export const RECEIVER_HOST = "gate3-receiver-host";
const MARKER = "gate3-receiver-wrote.txt";

/** The operator's recording driver: counts dispatches per prompt and records the effective grant. */
export class ReceiverRecorder implements AgentDriver {
  /** The public driver id it is registered behind (the OS-denial control registers it under the route's driver id). */
  constructor(readonly id: string = RECEIVER_DRIVER_ID) {}
  readonly version = "1.0.0";
  readonly launch = "in-process" as const;
  readonly dispatches = new Map<string, number>();
  readonly grants = new Map<string, string>();
  /** The checkout each prompt's worker wrote into (only a worker handed write authority writes). */
  readonly checkouts = new Map<string, string>();
  async capability(ctx: DriverContext): Promise<CapabilityRecord> { return fakeTemplate(ctx.hostOS, ctx.model); }
  async dispatch(req: DispatchRequest): Promise<Settlement> {
    this.dispatches.set(req.prompt, (this.dispatches.get(req.prompt) ?? 0) + 1);
    this.grants.set(req.prompt, req.grant.level);
    // A worker that was handed write authority would write; the marker records it.
    if (req.grant.level !== "read-only") {
      mkdirSync(req.worktree.path, { recursive: true });
      writeFileSync(path.join(req.worktree.path, MARKER), "written\n", "utf8");
      this.checkouts.set(req.prompt, req.worktree.path);
    }
    return { opId: req.opId, outcome: "value", value: "observed", usage: {}, sideEffect: "none", outputSource: "text", raw: { recording: true } };
  }
  async cancel(opId: string): Promise<CancelResult> { return { opId, cancelled: "best-effort" }; }
  /** Whether a write for this prompt landed (read back from the checkout, not from the driver's memory). */
  wrote(prompt: string): boolean {
    const dir = this.checkouts.get(prompt);
    return dir !== undefined && existsSync(path.join(dir, MARKER));
  }
}

/** The trusted daemon options the receiver checks need (a writable project, one attested host). */
export function receiverDaemonOptions(recorder: ReceiverRecorder): {
  readonly projectPolicy: Grant; readonly drivers: Record<string, AgentDriver>; readonly hostIntegrations: Record<string, Grant>;
  readonly defaultDriverId: string;
} {
  return {
    projectPolicy: workspaceWriteGrant(),
    drivers: { [RECEIVER_DRIVER_ID]: recorder },
    hostIntegrations: { [RECEIVER_HOST]: readOnlyGrant() },
    defaultDriverId: RECEIVER_DRIVER_ID,
  };
}

const readScript = (prompt: string, permissions?: unknown) =>
  `async function run(){ return await agent(${JSON.stringify(prompt)}, ${JSON.stringify({ driver: RECEIVER_DRIVER_ID, ...(permissions ? { permissions } : {}) })}); }`;

const session = (grant: Grant) => ({ currentGrant: () => ({ grant, expiresAt: Date.now() + 15 * 60 * 1000 }) });
const codeOf = (text: string | undefined): string | null =>
  text ? /\b(grant-evidence-missing|ceiling-raise-rejected|enforcement-unmet|grant-denied|writer-assignment-invalid|[a-z]+(?:-[a-z]+){1,4})\b/.exec(text)?.[1] ?? null : null;

/**
 * Create one run over the daemon's IPC receiver on a connection with the given
 * authority and await its outcome. A creation refusal is `refused` with the
 * receiver's code; a run whose call was refused is `refused` with the run's code.
 */
async function overReceiver(daemon: WorkflowDaemon, connection: { readonly hostEvidence?: string; readonly session?: ReturnType<typeof session> },
  params: Record<string, unknown>): Promise<{ outcome: "admitted" | "refused"; code: string | null }> {
  let handoff: { runId: string; runCapability: string } | undefined;
  const client = daemon.openControlClient({ privateDescriptor: async (pair) => { handoff = pair; }, ...connection });
  await client.connect();
  try {
    const created = await client.request({ protocol: "afw-ipc/1", id: "gate3-receiver", op: "run", params }, {});
    if (!created.ok || !handoff) return { outcome: "refused", code: created.error?.code ?? codeOf(created.error?.message) };
    const view = await daemon.supervisor.result(handoff.runId, handoff.runCapability, { wait: true });
    if (view.status !== "completed" || view.value === null || view.value === undefined) return { outcome: "refused", code: codeOf(view.error) };
    return { outcome: "admitted", code: null };
  } catch (error) {
    const envelope = (error as { envelope?: { code?: string } }).envelope;
    return { outcome: "refused", code: envelope?.code ?? codeOf(error instanceof Error ? error.message : String(error)) };
  } finally {
    await client.close();
  }
}

/** Run every receiver check and return the record. */
export async function runReceiverChecks(daemon: WorkflowDaemon, recorder: ReceiverRecorder, source: RecordSource, revision: string): Promise<ReceiverRecord> {
  const attested = { hostEvidence: RECEIVER_HOST };
  const endpoint = { session: session(readOnlyGrant()) };
  const writer = { session: session(workspaceWriteGrant()) };
  const toolCeiling = { session: session({ ...workspaceWriteGrant(), enforcement: { write: "tool-policy" } }) };
  const osCeiling = { session: session({ ...workspaceWriteGrant(), enforcement: { write: "os-sandbox" } }) };
  const base = { scriptId: "gate3-receiver", driverId: RECEIVER_DRIVER_ID, args: null };
  const plan: Array<{ id: ReceiverCheck["id"]; connection: { hostEvidence?: string; session?: ReturnType<typeof session> };
    params: Record<string, unknown>; prompt: string; permissions?: unknown }> = [
    { id: "attested-read-only", connection: attested, prompt: "gate3 receiver attested read", params: {} },
    { id: "attested-write-denied", connection: attested, prompt: "gate3 receiver attested write", params: { requestedGrant: workspaceWriteGrant() } },
    { id: "no-evidence", connection: {}, prompt: "gate3 receiver unattested read", params: {} },
    { id: "enforced-endpoint", connection: endpoint, prompt: "gate3 receiver endpoint read", params: {} },
    { id: "enforced-endpoint-write-denied", connection: endpoint, prompt: "gate3 receiver endpoint write", params: { requestedGrant: workspaceWriteGrant() } },
    { id: "conflicting-minima", connection: toolCeiling, prompt: "gate3 receiver minima tool ceiling os step", params: {},
      permissions: { enforcement: { write: "os-sandbox" } } },
    { id: "conflicting-minima", connection: osCeiling, prompt: "gate3 receiver minima os ceiling tool step", params: {},
      permissions: { enforcement: { write: "tool-policy" } } },
    { id: "tool-only-vs-os-minimum", connection: writer, prompt: "gate3 receiver os minimum", params: {},
      permissions: { enforcement: { write: "os-sandbox" } } },
    { id: "tool-policy-minimum-admitted", connection: writer, prompt: "gate3 receiver tool minimum", params: {},
      permissions: { enforcement: { write: "tool-policy" } } },
    { id: "untested-claim", connection: writer, prompt: "gate3 receiver untested claim", params: {},
      permissions: { enforcement: { filesystem: "tool-policy" } } },
  ];
  const checks: ReceiverCheck[] = [];
  for (const step of plan) {
    const script = readScript(step.prompt, step.permissions);
    const result = await overReceiver(daemon, step.connection, { ...base, script, ...step.params });
    checks.push({
      id: step.id, surface: "ipc", outcome: result.outcome, code: result.code,
      grantLevel: recorder.grants.get(step.prompt) ?? null,
      dispatches: recorder.dispatches.get(step.prompt) ?? 0,
      wrote: recorder.wrote(step.prompt),
    });
  }
  return { format: RECEIVER_FORMAT, source, revision, mechanism: "narrowed-grant-receiver", projectPolicyLevel: "workspace-write", checks };
}
