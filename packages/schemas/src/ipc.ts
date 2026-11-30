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

import type { ErrorEnvelope, ProgressCard } from "./types.ts";

/** The IPC wire protocol tag; every envelope carries it so a mismatched peer is refused. */
export const IPC_PROTOCOL = "afw-ipc/1" as const;

/** The IPC wire protocol tag type. */
export type IpcProtocol = typeof IPC_PROTOCOL;

/**
 * The supervisor control operations reachable over the authenticated channel.
 * `run` is the top-level creation path; `create-child` is the distinct
 * child-only path (section 8.3). `resume` (revised-script selection) is
 * CLI-only (section 6.1).
 */
export type IpcOperationName =
  | "run"
  | "create-child"
  | "status"
  | "result"
  | "stop"
  | "resume"
  | "answer"
  | "approve";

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
export interface IpcResponseEnvelope<TResult = unknown> {
  readonly protocol: IpcProtocol;
  /** Echoes the request `id`. */
  readonly id: string;
  readonly ok: boolean;
  readonly result?: TResult;
  readonly error?: ErrorEnvelope;
}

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

/** The lifecycle status a run registry entry reports. */
export type RunRegistryStatus =
  | "running"
  | "paused"
  | "awaiting-reconciliation"
  | "settled"
  | "failed";

/**
 * One on-disk run registry entry under `<work root>/runs/<run id>/` (section
 * 8.1). Discovery metadata only: it names where to reach the supervisor and the
 * run's lifecycle status, and carries no capability or bearer material.
 */
export interface RunRegistryEntry {
  readonly runId: string;
  readonly entrypoint: string;
  readonly status: RunRegistryStatus;
  /** Creation timestamp (ISO-8601). */
  readonly createdAt: string;
  /** The same-user control endpoint to reach the owning supervisor. */
  readonly controlEndpoint: string;
  /** The owning supervisor process id, where the platform exposes it. */
  readonly supervisorPid?: number;
}
