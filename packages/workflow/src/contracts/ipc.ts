// Request-scoped authentication is supplied by the local transport. Frames only
// contain public data. Private presentations and verified identities stay in-process.
import { decodeIpcFrame, encodeIpcFrame, IPC_PROTOCOL, isIpcMergeParams, isRunId } from "@afw/schemas";
import type {
  IpcCreationHandoff, IpcDecision, IpcMergeParams, IpcMergeReply, IpcProgressNotification, IpcRequestEnvelope, IpcResponseEnvelope,
  ProgressCard, PrivateControlChannel,
} from "@afw/schemas";
import type { Grant } from "../permissions/grant.ts";
import type { ServerAuthenticator } from "../ipc/identity.ts";
import type { MergeOutcome, MergeRequest } from "./commit-service.ts";

export type IpcRequest = IpcRequestEnvelope;
export type IpcReply = IpcResponseEnvelope;
export type IpcNotification = IpcProgressNotification;
export type RunHandoff = IpcCreationHandoff;
export type { IpcMergeParams, IpcMergeReply };
export type { IpcMergeRefusalCode } from "@afw/schemas";
export type { SupervisorHandlerRequest, SupervisorReaderGrant } from "@afw/schemas";

/**
 * Map validated IPC `merge` params onto the commit service's merge request (spec 7.3
 * step 5): the selection is exactly the supplied commit ids, on the expected base.
 */
export function mergeRequestFromIpc(params: IpcMergeParams): MergeRequest {
  return { integrationBase: params.expectedIntegrationBase, destination: params.destination, commits: [...params.commitIds] };
}

/**
 * Map a commit-service merge outcome onto the IPC reply. A refusal that carries no
 * typed code is reported as `merge-unverified` — a refusal is never presented as a
 * merge, and an unclassified refusal never widens to success.
 */
export function mergeReplyFromOutcome(outcome: MergeOutcome): IpcMergeReply {
  if (outcome.merged) return { merged: true, destination: outcome.destination, commit: outcome.commit };
  return { merged: false, code: outcome.code ?? "merge-unverified", reason: outcome.reason.trim() || "the merge was refused" };
}

/**
 * The connection-bound authority a transport installs AFTER it has independently
 * authenticated a peer (spec 7.6/8.1/9.3). The receiver derives the host ceiling and
 * the interactive human identity from this binding — never from a self-asserted
 * request string — so a connection that was not authenticated as a host, or whose
 * grant has expired, cannot create a top-level run or settle a human decision.
 */
export interface IpcPeerSession {
  /** The connection-bound host ceiling and its expiry, or undefined when none was attested. */
  currentGrant(): { readonly grant: Grant; readonly expiresAt: number } | undefined;
  /**
   * Verify that the live peer is the interactive human the decision is attributed
   * to, bound to this exact decision. Returns the verified identity and its expiry,
   * or undefined to refuse (leaving zero journaled decisions).
   */
  verifyHuman?(decision: IpcDecision, evidence?: string):
    { readonly identity: string; readonly expiresAt: number } | undefined;
}

export interface IpcPeerIdentity {
  readonly sameUser: boolean;
  readonly user: string;
  /** The verified interactive adapter for this connection, independent of host grant. */
  readonly verifyHuman?: IpcPeerSession["verifyHuman"];
  /** Installed by the accepting transport after independently authenticating this connection. */
  readonly session?: IpcPeerSession;
}
export interface IpcEndpointInfo { readonly address: string }

/** Out-of-band presentation to the authenticated peer on this one request. */
export interface IpcPresentation {
  readonly runCapability?: string;
  readonly childCredential?: string;
  readonly humanEvidence?: string;
  readonly hostEvidence?: string;
}
export type IpcAuthority =
  | { readonly kind: "creator"; readonly grant: Grant }
  | { readonly kind: "child"; readonly parentRunId: string; readonly grant: Grant; readonly childCredential?: string }
  | { readonly kind: "owner"; readonly runId: string; readonly grant: Grant; readonly humanIdentity?: string; readonly runCapability?: string };

export type IpcVerification = IpcAuthority | { readonly kind: "refused"; readonly code: string } | undefined;

/** A descriptor pinned to this request's authenticated recipient. */
export type { PrivateControlChannel };
export interface IpcRequestChannel {
  readonly peer: IpcPeerIdentity;
  /** Authenticate the private presentation for this request and derive the receiver's ceiling. */
  verify(request: IpcRequest): Promise<IpcVerification>;
  readonly signal?: AbortSignal;
  /** Attest an open, private descriptor. Refuse before invoking any creating handler if absent. */
  prepareHandoff(): Promise<PrivateControlChannel | undefined>;
  send(bytes: Uint8Array): Promise<void>;
}

export interface IpcRequestContext {
  readonly peer: IpcPeerIdentity;
  readonly signal?: AbortSignal;
  readonly authority: IpcAuthority;
  readonly handoff?: PrivateControlChannel;
  progress(card: ProgressCard): Promise<void>;
}
export type IpcRequestHandler = (message: IpcRequest, context: IpcRequestContext) => Promise<IpcReply>;
export interface IpcClientTransport {
  connect(): Promise<void>;
  request(message: IpcRequest, presentation: IpcPresentation,
    onProgress?: (notification: IpcNotification) => void): Promise<IpcReply>;
  close(): Promise<void>;
}
export interface IpcServerTransport {
  listen(handler: IpcRequestHandler, authenticate?: ServerAuthenticator): Promise<IpcEndpointInfo>;
  close(): Promise<void>;
}

/** Required by the Wave 4 supervisor and attach clients. The operating-system
 * adapter authenticates the accepted peer and binds private handoff descriptors
 * to that connection. The in-process test server cannot satisfy this interface. */
export interface AddressableIpcTransport {
  readonly kind: "os-local";
  listen(handler: IpcRequestHandler, authenticate?: ServerAuthenticator): Promise<IpcEndpointInfo>;
  /**
   * Return an already connected client. Peer authentication belongs to this adapter.
   * A creating client supplies its connection-level host attestation (`hostEvidence`,
   * resolved into the connection-bound session) and its private handoff descriptor; a
   * second client dialing by run id supplies neither and drives with a presented
   * capability.
   */
  connect(endpoint: IpcEndpointInfo, options?: {
    readonly hostEvidence?: string;
    readonly privateDescriptor?: (pair: RunHandoff) => Promise<void>;
  }): Promise<IpcClientTransport>;
  close(): Promise<void>;
}

/** Execute one framed request on its authenticated request channel. */
export async function receiveIpcRequest(
  bytes: Uint8Array, channel: IpcRequestChannel, handler: IpcRequestHandler,
): Promise<Uint8Array> {
  const request = decodeIpcFrame(bytes);
  if (!("op" in request)) throw new Error("expected a control request");
  const fail = (code: string) => encodeIpcFrame({ protocol: IPC_PROTOCOL, id: request.id, ok: false,
    error: { code, message: "control request refused", remediation: "present the required private authority", retriable: false } });
  if (!channel.peer.sameUser) return fail("unauthorized");
  const scope = await channel.verify(request);
  const params = request.params as { runId?: unknown; parentRunId?: unknown; wait?: unknown } | null;
  const creating = request.op === "run" || request.op === "create-child";
  if (!scope) return fail("unauthorized");
  if (scope.kind === "refused") return fail(scope.code);
  if (request.op === "run" && scope.kind !== "creator") return fail("unauthorized");
  if (request.op === "create-child" && (scope.kind !== "child" ||
      (params?.parentRunId !== undefined && params.parentRunId !== scope.parentRunId))) return fail("unauthorized");
  if (!creating && (scope.kind !== "owner" || !isRunId(params?.runId) || params.runId !== scope.runId)) return fail("unauthorized");
  if ((request.op === "answer" || request.op === "approve") &&
      (scope.kind !== "owner" || !scope.humanIdentity?.trim())) return fail("human-evidence-required");
  // An explicit merge names exactly the verified commit ids, the destination branch
  // and the expected base; a malformed selection is refused before any handler runs.
  if (request.op === "merge" && !isIpcMergeParams(request.params)) return fail("invalid-merge-request");
  const privateChannel = creating ? await channel.prepareHandoff() : undefined;
  if (creating && !privateChannel) return fail("private-handoff-unavailable");
  let active = true;
  let handedOff: string | undefined;
  let deliveryStarted = false;
  const context: IpcRequestContext = {
    peer: channel.peer, authority: scope,
    ...(channel.signal && { signal: channel.signal }),
    ...(privateChannel && { handoff: {
      async deliver(pair: RunHandoff) {
        if (!active || deliveryStarted || !isRunId(pair.runId) || !pair.runCapability) throw new Error("invalid handoff");
        deliveryStarted = true;
        await privateChannel.deliver(pair);
        handedOff = pair.runId;
      },
    } }),
    async progress(card) {
      if (!active || request.op !== "result" || params?.wait !== true || card.runId !== params.runId) {
        throw new Error("progress outside the waiting request");
      }
      await channel.send(encodeIpcFrame({ protocol: IPC_PROTOCOL, id: request.id, kind: "progress", card }));
    },
  };
  try {
    const reply = await handler(request, context);
    if (reply.id !== request.id) throw new Error("uncorrelated reply");
    if (creating && reply.ok) {
      const ack = reply.result;
      if (!handedOff || !ack || typeof ack !== "object" || Object.keys(ack).length !== 1 ||
          !("runId" in ack) || ack.runId !== handedOff) return fail("invalid-creation-ack");
    }
    return encodeIpcFrame(reply);
  } finally {
    active = false;
  }
}
