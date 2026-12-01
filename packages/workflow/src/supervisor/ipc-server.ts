// The authenticated IPC control server (spec 8.1, 8.3, 8.4).
//
// The detached supervisor owns its runs independent of any client; clients reach it
// over an authenticated local control channel restricted to the same OS user and
// present their authority OUT OF BAND (never in a frame). This server wires the
// supervisor to a transport by supplying two things the wave-2 `ipc` session needs:
//
//   - an `authenticator` that maps a request's presented evidence AND its
//     connection-bound session to the receiver's authority (creator / child /
//     owner). The top-level ceiling is derived from a receiver-authenticated
//     host/session binding with an expiry (spec 7.6) — never from a self-asserted
//     request string; an explicit raise above it is refused BEFORE admission, and an
//     absent binding yields `grant-evidence-missing`. An interactive human identity
//     is resolved ONLY through the connection's trusted interactive adapter
//     (`verifyHuman`), bound to the exact decision (spec 9.3); a self-asserted or
//     stale identity leaves zero journaled decisions. An owner capability is NEVER
//     recovered from a run id — it must be presented (spec 8.1); and
//   - a `handler` that routes each op to the supervisor using ONLY the
//     request-scoped verified authority (no service-wide presentation map): top-level
//     `run` and the distinct child-only `create-child` deliver the minted capability
//     on the private handoff and return only the run id; `status`/`result`/`stop`/
//     `resume`/`answer`/`approve` are owner-authenticated control operations.
//
// Bearer material never enters a reply body, a log or model-visible content; the
// run capability is delivered only on the private handoff channel.

import { IPC_PROTOCOL, isIpcGateAction, parseIpcMergeParams } from "@afw/schemas";
import type { Grant as SchemaGrant, IpcDecision } from "@afw/schemas";
import { raisesAbove, type Grant } from "../permissions/grant.ts";

/** The IPC authority's grant uses the schema Grant shape (mutable arrays); the
 * supervisor's grant is structurally identical with readonly arrays — one cast at
 * this boundary keeps the two type origins aligned. */
function asAuthorityGrant(grant: Grant): SchemaGrant {
  return grant as unknown as SchemaGrant;
}
import type {
  IpcPeerIdentity, IpcPresentation, IpcReply, IpcRequest, IpcRequestContext,
  IpcEndpointInfo, IpcServerTransport, IpcVerification,
} from "../contracts/ipc.ts";
import { ControlError, type RunRequest, type Supervisor } from "./supervisor.ts";
import type { GateAction } from "./approval.ts";

interface RunParams {
  readonly script?: string;
  readonly scriptId?: string;
  readonly driverId?: string;
  readonly args?: unknown;
  readonly requestedGrant?: Grant;
  /** The interaction policy the public caller selected (resolved at creation, spec 9.3). */
  readonly interaction?: "autonomous" | "may-ask";
}

function reply(id: string, result: unknown): IpcReply {
  return { protocol: IPC_PROTOCOL, id, ok: true, result };
}
function fail(id: string, code: string, message: string, remediation: string): IpcReply {
  return { protocol: IPC_PROTOCOL, id, ok: false, error: { code, message, remediation, retriable: false } };
}

/**
 * Serve one supervisor's control surface over an IPC transport. The same instance
 * supplies the `authenticator` and the `handler`; the offline in-process server (and
 * a process-backed socket in production) wires them through the wave-2 session.
 */
export class SupervisorIpcServer {
  constructor(
    private readonly supervisor: Supervisor,
    private readonly projectPolicy: Grant | string,
  ) {}

  /** Register this server's handler on a transport whose authenticator is `authenticator()`. */
  async listen(transport: IpcServerTransport): Promise<IpcEndpointInfo> {
    // Pass the authenticator so an OS-backed transport (which, unlike the in-process
    // pair, is not constructed with it) derives the receiver authority identically.
    const endpoint = await transport.listen((message, context) => this.handle(message, context), this.authenticator());
    if (!endpoint.address.startsWith("afw-ipc-inproc:")) this.supervisor.bindControlEndpoint(endpoint.address);
    return endpoint;
  }

  /** The receiver-side authenticator the transport consults for every request. */
  authenticator() {
    return (request: IpcRequest, presentation: IpcPresentation, peer: IpcPeerIdentity) =>
      this.authenticate(request, presentation, peer);
  }

  private readerGrant(peer: IpcPeerIdentity): Grant {
    const bound = peer.session?.currentGrant();
    return bound && bound.expiresAt > Date.now() ? bound.grant : this.supervisor.resolvedGrantFallback();
  }

  /**
   * Resolve the request-scoped verified authority (never retained in a service-wide
   * map). The verified authority carries exactly what the handler needs — the derived
   * grant, the presented bearer the supervisor re-verifies, and, only for a decision,
   * the connection-verified human identity — so the handler never consults a
   * presentation keyed by wire id (which could collide across connections or retain
   * bearer material on a refusal).
   */
  private async authenticate(
    request: IpcRequest,
    presentation: IpcPresentation,
    peer: IpcPeerIdentity,
  ): Promise<IpcVerification> {
    if (!peer.sameUser) return undefined;

    if (request.op === "run") {
      // The top-level ceiling is derived ONLY from the CONNECTION-authenticated session
      // binding the transport installed (spec 7.6). A self-presented `hostEvidence`
      // string on the public wire is NOT trusted: an unbound peer (no session, or an
      // expired one) is refused `grant-evidence-missing` — a credential-less connection
      // is never a fresh top-level caller. The in-process/OS transports install the
      // session when the connection genuinely attests the host (the composition binds it).
      const bound = peer.session?.currentGrant?.();
      if (!bound) return { kind: "refused", code: "grant-evidence-missing" };
      if (bound.expiresAt <= Date.now()) return { kind: "refused", code: "grant-evidence-expired" };
      const ceiling = bound.grant as unknown as Grant;
      // Reject an explicit raise BEFORE admission (not clamp): a request that would
      // raise authority above the attested ceiling is refused fail-closed.
      const requested = (request.params as RunParams | null)?.requestedGrant;
      if (requested && raisesAbove(requested, ceiling)) return { kind: "refused", code: "ceiling-raise-rejected" };
      return { kind: "creator", grant: asAuthorityGrant(ceiling) };
    }

    if (request.op === "create-child") {
      const cred = this.supervisor.credentialRegistry().verifyChildCredential(presentation.childCredential);
      if (!cred) return undefined;
      const requested = (request.params as RunParams | null)?.requestedGrant;
      if (requested && raisesAbove(requested, cred.ceiling)) return { kind: "refused", code: "ceiling-raise-rejected" };
      return {
        kind: "child", parentRunId: cred.parentRunId, grant: asAuthorityGrant(cred.ceiling),
        ...(presentation.childCredential ? { childCredential: presentation.childCredential } : {}),
      };
    }

    // Owner-authenticated control operations. The capability is presented, never
    // recovered from the run id.
    const runId = (request.params as { runId?: unknown } | null)?.runId;
    if (typeof runId !== "string" || !this.supervisor.verifyRunCapability(runId, presentation.runCapability)) {
      return undefined;
    }
    // The owner authority carries the READER's LIVE grant from the connection-bound
    // session, so a read is authorized against the producing provenance AND the reader's
    // current authority (B7/F43). A MISSING or EXPIRED reader session NEVER grants the
    // producing run's authority — it fails closed to the read-only default, so the
    // reader check actually runs (a sessionless reader cannot read a value produced
    // under broader authority than read-only).
    const grant = this.readerGrant(peer);

    let humanIdentity: string | undefined;
    if (request.op === "answer" || request.op === "approve") {
      // The human identity is resolved ONLY by the connection's trusted interactive
      // adapter, bound to this exact decision (spec 9.3). A self-asserted evidence
      // string, or a connection with no interactive adapter, yields no identity, so the
      // decision is refused and the journal records nothing.
      const params = (request.params ?? {}) as Record<string, unknown>;
      const action = request.op === "approve"
        ? (isIpcGateAction(params["decision"]) ? params["decision"] : undefined)
        : "answer";
      if (!action || typeof params["opId"] !== "string" || typeof params["revision"] !== "string") {
        return { kind: "refused", code: "invalid-decision" };
      }
      const decision: IpcDecision = {
        runId, opId: String(params["opId"]), revision: String(params["revision"]), action,
      };
      const verifyHuman = peer.verifyHuman ?? peer.session?.verifyHuman;
      const verified = verifyHuman?.(decision, presentation.humanEvidence);
      if (verified && verified.expiresAt > Date.now() && verified.identity.trim()) {
        humanIdentity = verified.identity;
      }
    }

    return {
      kind: "owner", runId, grant: asAuthorityGrant(grant),
      ...(presentation.runCapability ? { runCapability: presentation.runCapability } : {}),
      ...(humanIdentity ? { humanIdentity } : {}),
    };
  }

  private async handle(message: IpcRequest, context: IpcRequestContext): Promise<IpcReply> {
    const params = (message.params ?? {}) as Record<string, unknown>;
    const authority = context.authority;
    try {
      switch (message.op) {
        case "run":
          return await this.handleRun(message, context, params);
        case "create-child":
          return await this.handleChild(message, context, params);
        case "status": {
          if (authority.kind !== "owner") return this.unauthorized(message);
          // Every card is authorized against the connection's LIVE reader grant (a
          // sessionless or expired reader fails closed to read-only; review B2).
          const card = this.supervisor.status(authority.runId, authority.runCapability!,
            { liveReaderGrant: () => this.readerGrant(context.peer) });
          return reply(message.id, card);
        }
        case "result": {
          if (authority.kind !== "owner") return this.unauthorized(message);
          const wait = params["wait"] === true;
          const liveReaderGrant = () => this.readerGrant(context.peer);
          // The read is authorized BEFORE the first card is streamed (review B2); a reader
          // whose live grant no longer covers the producing grant receives no card at all.
          this.supervisor.authorizeRead(authority.runId, authority.runCapability!, liveReaderGrant);
          if (wait) {
            // Stream the current card before the final result (spec 8.2/8.3).
            try { await context.progress(this.supervisor.status(authority.runId, authority.runCapability!, { liveReaderGrant })); }
            catch { /* progress is best-effort and only on the waiting route */ }
          }
          const result = await this.supervisor.result(authority.runId, authority.runCapability!, {
            wait, liveReaderGrant,
            ...(context.signal ? { signal: context.signal } : {}),
            // Subscribe to LIVE changes so a later phase/question/approval reaches this
            // waiter (#8); progress is relayed only on the waiting route for this run.
            ...(wait ? { onProgress: (card) => { void context.progress(card).catch(() => {}); } } : {}),
          });
          return reply(message.id, result);
        }
        case "stop": {
          if (authority.kind !== "owner") return this.unauthorized(message);
          const stopped = await this.supervisor.stop(authority.runId, authority.runCapability!);
          return reply(message.id, stopped);
        }
        case "resume": {
          if (authority.kind !== "owner") return this.unauthorized(message);
          const revised = params["revisedScript"];
          const result = await this.supervisor.resume(
            authority.runId, authority.runCapability!, this.projectPolicy,
            {
              ...(typeof revised === "string" ? { revisedScript: revised } : {}),
              // Carry the resumer's LIVE reader grant so a narrowed resumer cannot act
              // beyond its current authority (#2); the resumed run is bounded by it.
              readerGrant: authority.grant as unknown as Grant,
            },
          );
          return reply(message.id, {
            runId: result.runId, status: result.status,
            ...(result.value !== undefined ? { value: result.value } : {}),
            ...(result.error ? { error: result.error } : {}),
            ...(result.blockedOps.length ? { blockedOps: result.blockedOps } : {}),
          });
        }
        case "merge": {
          // The explicit merge (spec 7.3 step 5): the run capability (owner authority) AND
          // the receiver-derived write authority — the connection's LIVE grant (a
          // sessionless reader fails closed to read-only, so it is `grant-denied`). The
          // params were validated by `receiveIpcRequest`; the selection is exactly the
          // supplied commit ids, never a branch name or a later tip.
          if (authority.kind !== "owner") return this.unauthorized(message);
          const merge = parseIpcMergeParams(message.params);
          const result = await this.supervisor.merge(authority.runId, authority.runCapability!, {
            commitIds: merge.commitIds, destination: merge.destination, expectedIntegrationBase: merge.expectedIntegrationBase,
          }, { writerGrant: this.readerGrant(context.peer) });
          return reply(message.id, result);
        }
        case "answer": {
          // receiveIpcRequest already enforced a verified human for this op.
          const result = this.supervisor.answerQuestion({
            runId: authority.kind === "owner" ? authority.runId : String(params["runId"]),
            opId: String(params["opId"]),
            revision: String(params["revision"]),
            humanIdentity: (authority as { humanIdentity?: string }).humanIdentity!,
            runCapabilityToken: (authority as { runCapability?: string }).runCapability!,
            answer: params["answer"],
          });
          return reply(message.id, result);
        }
        case "approve": {
          // Share the validated gate action: a deny is a deny. An unrecognized action
          // is refused — never defaulted to approve (the review's deny-as-approve bug).
          if (!isIpcGateAction(params["decision"])) {
            return fail(message.id, "invalid-decision",
              "the approve request carried no recognized decision (approve|deny)",
              "send an explicit approve or deny decision");
          }
          const action: GateAction = params["decision"];
          const result = this.supervisor.decideGate(action, {
            runId: authority.kind === "owner" ? authority.runId : String(params["runId"]),
            opId: String(params["opId"]),
            revision: String(params["revision"]),
            humanIdentity: (authority as { humanIdentity?: string }).humanIdentity!,
            runCapabilityToken: (authority as { runCapability?: string }).runCapability!,
          });
          return reply(message.id, result);
        }
        default:
          return fail(message.id, "unsupported-op", `the op ${message.op} is not served over IPC`,
            "use a supported control operation");
      }
    } catch (err) {
      if (err instanceof ControlError) {
        return { protocol: IPC_PROTOCOL, id: message.id, ok: false, error: err.envelope };
      }
      return fail(message.id, "control-failed", `the control operation failed: ${String(err)}`,
        "inspect the supervisor and retry");
    }
  }

  private unauthorized(message: IpcRequest): IpcReply {
    return fail(message.id, "unauthorized", "the control operation requires an owner capability",
      "present the run capability delivered at run creation");
  }

  private async handleRun(
    message: IpcRequest,
    context: IpcRequestContext,
    params: Record<string, unknown>,
  ): Promise<IpcReply> {
    if (context.authority.kind !== "creator" || !context.handoff) {
      return fail(message.id, "unauthorized", "a top-level run requires a creator ceiling and a private channel",
        "attest a host integration and designate a private control descriptor");
    }
    const p = params as RunParams;
    // The receiver validates creation params and resolves an omitted driver/script
    // (never stringifies a missing field); it admits the args verbatim before claiming
    // a run directory. The raw public params are passed through untouched.
    const request: Omit<RunRequest, "callerGrant" | "capability" | "onCreated" | "script" | "scriptId" | "driverId"> & {
      script?: string; scriptId?: string; driverId?: string;
    } = {
      ...(typeof p.script === "string" ? { script: p.script } : {}),
      ...(typeof p.scriptId === "string" ? { scriptId: p.scriptId } : {}),
      ...(typeof p.driverId === "string" ? { driverId: p.driverId } : {}),
      args: p.args ?? null, ...(p.requestedGrant ? { requestedGrant: p.requestedGrant } : {}),
      // Resolve the interaction policy at public creation (spec 9.3): a public run is
      // only `may-ask` when the caller selected it, never silently autonomous when it
      // wanted to be asked.
      ...(p.interaction === "may-ask" || p.interaction === "autonomous" ? { interaction: p.interaction } : {}),
    };
    const created = await this.supervisor.createDetachedRun(request as Omit<RunRequest, "callerGrant" | "capability" | "onCreated">, this.projectPolicy, {
      ceiling: context.authority.grant,
      deliver: (handoff) => context.handoff!.deliver({ runId: handoff.runId, runCapability: handoff.runCapability }),
    });
    return reply(message.id, { runId: created.runId });
  }

  private async handleChild(
    message: IpcRequest,
    context: IpcRequestContext,
    params: Record<string, unknown>,
  ): Promise<IpcReply> {
    if (context.authority.kind !== "child" || !context.handoff) {
      return fail(message.id, "unauthorized", "child creation requires a child credential and a private channel",
        "present the parent-bound child credential and a private control descriptor");
    }
    const p = params as RunParams;
    const request = {
      ...(typeof p.script === "string" ? { script: p.script } : {}),
      ...(typeof p.scriptId === "string" ? { scriptId: p.scriptId } : {}),
      ...(typeof p.driverId === "string" ? { driverId: p.driverId } : {}),
      args: p.args ?? null, ...(p.requestedGrant ? { requestedGrant: p.requestedGrant } : {}),
      ...(p.interaction === "may-ask" || p.interaction === "autonomous" ? { interaction: p.interaction } : {}),
    } as Omit<RunRequest, "callerGrant" | "parentRunId" | "childCredentialDigest" | "capability" | "onCreated">;
    const created = await this.supervisor.createDetachedChild(
      context.authority.childCredential,
      request,
      this.projectPolicy,
      (handoff) => context.handoff!.deliver({ runId: handoff.runId, runCapability: handoff.runCapability }),
    );
    return reply(message.id, { runId: created.runId });
  }
}
