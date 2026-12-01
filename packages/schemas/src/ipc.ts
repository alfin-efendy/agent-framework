// The IPC control-channel message shapes and the on-disk run-registry format
// (spec section 8.1), published here so the daemon (server) and its clients
// (CLI, library) share one contract without depending on each other.
//
// The control channel is an authenticated local channel restricted to the same
// OS user. These are pure TypeScript shapes (no generated schema types): the
// transport primitive, the same-user auth and the framing are implemented by
// `@afw/workflow`'s `ipc` module (wave 2). Two invariants bind every shape:
//
//   - Bearer material (a run capability, a child credential, a human identity)
//     never travels in a message body, argv, shell text, MCP headers or logs.
//     It is presented out of band on the authenticated channel; a message may
//     carry only a non-secret digest of it. The private creation handoff
//     (`IpcCreationHandoff`) travels on its own private control descriptor.
//   - The on-disk run registry supplies discovery metadata only; a public
//     client cannot recover an owner capability from a run id.

import { validate } from "./validate.ts";
import type { ErrorEnvelope, ProgressCard } from "./types.ts";

/** The IPC wire protocol tag; every envelope carries it so a mismatched peer is refused. */
export const IPC_PROTOCOL = "afw-ipc/1" as const;

/** The IPC wire protocol tag type. */
export type IpcProtocol = typeof IPC_PROTOCOL;

/**
 * The supervisor control operations reachable over the authenticated channel.
 * `run` is the top-level creation path; `create-child` is the distinct
 * child-only path (section 8.3). `resume` (revised-script selection) is
 * CLI-only (section 6.1). `merge` (the explicit merge of exactly the selected
 * verified commit ids, section 7.3 step 5) is CLI- and IPC-only: the MCP
 * `workflow` family keeps its five tools.
 */
const OPERATIONS = ["run", "create-child", "status", "result", "stop", "resume", "answer", "approve", "merge"] as const;
export type IpcOperationName = typeof OPERATIONS[number];

/**
 * The params of an IPC `merge` request (spec 7.3 step 5). The selection is a set of
 * published, passing COMMIT IDS — never a branch name or a later tip — applied to the
 * expected integration base and published by a conditional update of `destination`.
 * The run capability that authorizes it is presented out of band like every owner
 * operation; the receiver additionally derives write authority (`grant-denied`).
 */
export interface IpcMergeParams {
  readonly runId: string;
  /** The exact verified commit ids to merge: non-empty, unique, full object ids. */
  readonly commitIds: readonly string[];
  /** The destination branch: `refs/heads/<name>` or a bare branch name. */
  readonly destination: string;
  /** The integration base every selected commit was verified against (a full object id). */
  readonly expectedIntegrationBase: string;
}

/**
 * The typed refusals of an IPC `merge` (spec 7.3 step 5):
 *   - `merge-unverified`: a selected id has no passing receipt, durable publication,
 *     matching base, or no longer matches its verified diff;
 *   - `merge-destination-moved`: the destination is no longer at the expected base;
 *   - `merge-extra-change`: the merge would introduce ancestors or tree changes beyond
 *     the selected verified commits;
 *   - `merge-conflict`: the checked diffs do not apply together on the base;
 *   - `grant-denied`: the receiver-derived authority does not permit the write.
 */
export const IPC_MERGE_REFUSAL_CODES = [
  "merge-unverified", "merge-destination-moved", "merge-extra-change", "merge-conflict", "grant-denied",
] as const;
export type IpcMergeRefusalCode = typeof IPC_MERGE_REFUSAL_CODES[number];

/** The reply of an IPC `merge`: the published checked merge, or a typed refusal. */
export type IpcMergeReply =
  | { readonly merged: true; readonly destination: string; readonly commit: string }
  | { readonly merged: false; readonly code: IpcMergeRefusalCode; readonly reason: string };

const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const BRANCH_SEGMENT = /^(?!\.)(?!.*\.lock$)[A-Za-z0-9._-]+$/;

/** A full git object id (SHA-1 or SHA-256 hex, lower case). */
export function isObjectId(value: unknown): value is string {
  return typeof value === "string" && OBJECT_ID.test(value);
}

/** A merge destination: `refs/heads/<name>` or a bare branch name; no other ref namespace. */
export function isMergeDestination(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 255) return false;
  const name = value.startsWith("refs/") ? (value.startsWith("refs/heads/") ? value.slice("refs/heads/".length) : "") : value;
  if (name.length === 0 || name.includes("..") || name === "HEAD" || name.startsWith("-")) return false;
  return name.split("/").every((segment) => BRANCH_SEGMENT.test(segment));
}

/** True only for well-formed merge params (exact keys, valid run id, ids and destination). */
export function isIpcMergeParams(value: unknown): value is IpcMergeParams {
  if (!object(value) || !keys(value, ["runId", "commitIds", "destination", "expectedIntegrationBase"])) return false;
  const ids = value.commitIds;
  return isRunId(value.runId) && Array.isArray(ids) && ids.length > 0 && ids.every(isObjectId) &&
    new Set(ids).size === ids.length && isMergeDestination(value.destination) &&
    isObjectId(value.expectedIntegrationBase) && !ids.includes(value.expectedIntegrationBase);
}

/** Parse merge params, throwing on anything malformed (never defaulted or coerced). */
export function parseIpcMergeParams(value: unknown): IpcMergeParams {
  if (!isIpcMergeParams(value)) throw new Error("invalid merge request");
  return value;
}

/**
 * Parse a merge reply into the validated shape. An unrecognized reply THROWS: a
 * mismatched receiver can never present a refusal (or garbage) as a merge.
 */
export function parseIpcMergeReply(result: unknown): IpcMergeReply {
  if (object(result) && result.merged === true && keys(result, ["merged", "destination", "commit"]) &&
      isMergeDestination(result.destination) && isObjectId(result.commit)) {
    return result as unknown as IpcMergeReply;
  }
  if (object(result) && result.merged === false && keys(result, ["merged", "code", "reason"]) &&
      IPC_MERGE_REFUSAL_CODES.some((code) => code === result.code) && nonempty(result.reason)) {
    return result as unknown as IpcMergeReply;
  }
  throw new Error("unrecognized merge reply");
}

/**
 * A request envelope sent from a client to the detached supervisor. `params`
 * is the operation-specific payload. Caller evidence is presented on the
 * authenticated channel, not in this body; `callerEvidenceDigest` is only a
 * non-secret reference (section 8.1).
 */
export interface IpcRequestEnvelope<TParams = unknown> {
  readonly protocol: IpcProtocol;
  /** Correlation id; the response and any progress notifications echo it. */
  readonly id: string;
  readonly op: IpcOperationName;
  readonly params: TParams;
  /** A non-secret digest of the presented caller evidence; never the bearer bytes. */
  readonly callerEvidenceDigest?: string;
}

/**
 * A response envelope. `ok` is true with a `result`, or false with the kit
 * `error` envelope; exactly one is present.
 */
export type IpcResponseEnvelope<TResult = unknown> = {
  readonly protocol: IpcProtocol;
  readonly id: string;
} & (
  | { readonly ok: true; readonly result: TResult; readonly error?: never }
  | { readonly ok: false; readonly error: ErrorEnvelope; readonly result?: never }
);

/**
 * A progress notification streamed to a waiting `result` request (the `{ wait }`
 * route, section 8.2/8.3). It correlates to the request `id` and carries the
 * rendered status card; the runtime renders it and the channel relays it
 * verbatim.
 */
export interface IpcProgressNotification {
  readonly protocol: IpcProtocol;
  /** The id of the waiting request this progress belongs to. */
  readonly id: string;
  readonly kind: "progress";
  readonly card: ProgressCard;
}

/** The immediate creation acknowledgement body (the run id reaches the client reply). */
export interface IpcCreationAck {
  readonly runId: string;
}

/** A human decision on an existing run (answer / approve / deny), section 9.3. */
export type IpcDecisionAction = "answer" | "approve" | "deny";

/** The two gate decisions an `approve` request carries (never defaulted). */
export type IpcGateAction = "approve" | "deny";

/** True only for a recognized gate decision; any other value is refused, never defaulted. */
export function isIpcGateAction(value: unknown): value is IpcGateAction {
  return value === "approve" || value === "deny";
}

/**
 * A human decision to be VERIFIED against the live connection by a trusted
 * interactive adapter (spec 9.3). The adapter binds the human to this exact run,
 * operation and revision; the supervisor never trusts a self-asserted identity.
 */
export interface IpcDecision {
  readonly runId: string;
  readonly opId: string;
  readonly revision: string;
  readonly action: IpcDecisionAction;
}

/**
 * The validated reply shape for an `answer`/`approve` control request, shared by
 * the receiver (which builds it) and the client (which parses it) so a deny is a
 * deny and a refusal is a refusal — never silently reinterpreted (spec 9.3).
 */
export type IpcDecisionReply =
  | { readonly status: "answered"; readonly value: unknown }
  | { readonly status: "approved" }
  | { readonly status: "denied"; readonly code: "approval-denied" }
  | { readonly status: "unauthorized" }
  | { readonly status: "refused"; readonly code: string };

/** The recognized decision-reply statuses; any other value is treated as a refusal. */
const DECISION_STATUSES = ["answered", "approved", "denied", "unauthorized", "refused"] as const;

/**
 * Parse a decision reply into the validated shape. An unrecognized status is
 * surfaced as a `refused` with an `unrecognized-decision-reply` code rather than
 * being read as success, so a mismatched receiver can never present a refusal as a
 * continuation (the review's deny-treated-as-approve defect).
 */
export function parseDecisionReply(result: unknown): IpcDecisionReply {
  const record = result !== null && typeof result === "object" ? (result as Record<string, unknown>) : {};
  const status = record["status"];
  if (!DECISION_STATUSES.some((s) => s === status)) {
    return { status: "refused", code: "unrecognized-decision-reply" };
  }
  if (status === "answered") return { status, value: record["value"] };
  if (status === "denied") return { status, code: "approval-denied" };
  if (status === "refused") return { status, code: typeof record["code"] === "string" ? record["code"] : "refused" };
  return { status } as IpcDecisionReply;
}

/**
 * The private creation handoff written to the creating client's designated
 * private control descriptor at creation (section 8.1/8.4). It carries the run
 * id and the minted run capability, and travels only on that private channel —
 * never in a response body, argv or log.
 */
export interface IpcCreationHandoff {
  readonly runId: string;
  /** The minted run capability, delivered on the private control descriptor only. */
  readonly runCapability: string;
}

export interface PrivateControlChannel {
  deliver(handoff: IpcCreationHandoff): Promise<void>;
}

const LIFECYCLES = ["created", "running", "paused", "awaiting-input", "awaiting-reconciliation",
  "completed", "failed", "cancelled"] as const;
export type RunRegistryStatus = typeof LIFECYCLES[number];

export interface RunRegistryEntry {
  readonly runId: string;
  readonly entrypoint: string;
  readonly lifecycle: RunRegistryStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly controlAddress: string;
  readonly supervisorPid?: number;
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}
function keys(value: Record<string, unknown>, required: string[], optional: string[] = []): boolean {
  return required.every(k => Object.hasOwn(value, k)) &&
    Object.keys(value).every(k => required.includes(k) || optional.includes(k));
}

/** One portable directory component on both supported platforms. */
export function isRunId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id.length <= 255 &&
    !/[^A-Za-z0-9_.-]/.test(id) && !id.endsWith(".") &&
    !/^(?:CON|NUL|PRN|AUX|COM[0-9]|LPT[0-9])(?:\.|$)/i.test(id);
}

function timestamp(value: unknown): value is string {
  return nonempty(value) && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value) &&
    Number.isFinite(Date.parse(value));
}

/** Reject unknown fields, unknown lifecycles and a directory/record identity mismatch. */
export function parseRegistryEntry(text: string, expectedRunId?: string): RunRegistryEntry {
  const v: unknown = JSON.parse(text);
  if (!object(v) || !keys(v, ["runId", "entrypoint", "lifecycle", "createdAt", "updatedAt", "controlAddress"], ["supervisorPid"]) ||
      !isRunId(v.runId) || (expectedRunId !== undefined && v.runId !== expectedRunId) ||
      !nonempty(v.entrypoint) || !nonempty(v.controlAddress) || !LIFECYCLES.some(s => s === v.lifecycle) ||
      !timestamp(v.createdAt) || !timestamp(v.updatedAt) || Date.parse(v.updatedAt) < Date.parse(v.createdAt) ||
      ("supervisorPid" in v && !(typeof v.supervisorPid === "number" && Number.isSafeInteger(v.supervisorPid) && v.supervisorPid > 0))) {
    throw new Error("invalid run registry entry");
  }
  return v as unknown as RunRegistryEntry;
}
export function serializeRegistryEntry(entry: RunRegistryEntry): string {
  const text = JSON.stringify(entry);
  parseRegistryEntry(text);
  return text;
}

export type IpcFrame = IpcRequestEnvelope | IpcResponseEnvelope | IpcProgressNotification;

function checkedFrame(v: unknown): IpcFrame {
  if (!object(v) || v.protocol !== IPC_PROTOCOL || !nonempty(v.id)) throw new Error("invalid IPC header");
  if (keys(v, ["protocol", "id", "op", "params"], ["callerEvidenceDigest"]) &&
      OPERATIONS.some(op => op === v.op) && (!("callerEvidenceDigest" in v) ||
        (typeof v.callerEvidenceDigest === "string" && /^sha-256:[0-9a-f]{64}$/.test(v.callerEvidenceDigest)))) {
    return v as unknown as IpcRequestEnvelope;
  }
  if (v.ok === true && keys(v, ["protocol", "id", "ok", "result"])) return v as unknown as IpcResponseEnvelope;
  if (v.ok === false && keys(v, ["protocol", "id", "ok", "error"]) && validate("error-envelope", v.error).ok) {
    return v as unknown as IpcResponseEnvelope;
  }
  if (v.kind === "progress" && keys(v, ["protocol", "id", "kind", "card"]) && validate("progress", v.card).ok) {
    return v as unknown as IpcProgressNotification;
  }
  throw new Error("invalid IPC envelope");
}

export const MAX_IPC_PAYLOAD_BYTES = 8 * 1024 * 1024;

/** Big-endian payload length followed by exactly one UTF-8 JSON envelope. */
export function encodeIpcFrame(frame: IpcFrame): Uint8Array {
  const json = JSON.stringify(frame);
  if (Buffer.byteLength(json) > MAX_IPC_PAYLOAD_BYTES) throw new Error("oversized IPC frame");
  checkedFrame(JSON.parse(json));
  const body = new TextEncoder().encode(json);
  const bytes = new Uint8Array(4 + body.length);
  new DataView(bytes.buffer).setUint32(0, body.length);
  bytes.set(body, 4);
  return bytes;
}
export function decodeIpcFrame(bytes: Uint8Array): IpcFrame {
  if (bytes.length < 4 || bytes.length - 4 > MAX_IPC_PAYLOAD_BYTES || new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0) !== bytes.length - 4) {
    throw new Error("invalid IPC frame length");
  }
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(4));
  return checkedFrame(JSON.parse(text));
}
