// The authenticated IPC control server (spec 8.1, 8.3, 8.4).
//
// The detached supervisor owns its runs independent of any client; clients reach it
// over an authenticated local control channel restricted to the same OS user and
// present their authority OUT OF BAND (never in a frame). This server wires the
// supervisor to a transport by supplying two things the wave-2 `ipc` session needs:
//
//   - an `authenticator` that maps a request's presented evidence to the receiver's
//     authority (creator / child / owner), resolving a top-level creator's ceiling
//     from the attested host integration (spec 7.6) and verifying an owner's run
//     capability through the credential registry. It NEVER recovers an owner
//     capability from a run id — the capability must be presented (spec 8.1); and
//   - a `handler` that routes each op to the supervisor: top-level `run` and the
//     distinct child-only `create-child` deliver the minted capability on the
//     private handoff and return only the run id; `status`/`result`/`stop`/
//     `answer`/`approve` are owner-authenticated control operations.
//
// Bearer material never enters a reply body, a log or model-visible content; the
// run capability is delivered only on the private handoff channel.

import { IPC_PROTOCOL } from "@afw/schemas";
import type { Grant as SchemaGrant } from "@afw/schemas";
import type { Grant } from "../permissions/grant.ts";

/** The IPC authority's grant uses the schema Grant shape (mutable arrays); the
 * supervisor's grant is structurally identical with readonly arrays — one cast at
 * this boundary keeps the two type origins aligned. */
function asAuthorityGrant(grant: Grant): SchemaGrant {
  return grant as unknown as SchemaGrant;
}
import type {
  IpcAuthority, IpcPeerIdentity, IpcPresentation, IpcReply, IpcRequest, IpcRequestContext,
  IpcEndpointInfo, IpcServerTransport,
} from "../contracts/ipc.ts";
import { ControlError, type RunRequest, type Supervisor } from "./supervisor.ts";
import type { GateAction } from "./approval.ts";

interface RunParams {
  readonly script?: string;
  readonly scriptId?: string;
  readonly driverId?: string;
  readonly args?: unknown;
  readonly requestedGrant?: Grant;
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
  /** Per-request presentations, stashed by `authenticate` and consumed by `handle`. */
  private readonly presentations = new Map<string, IpcPresentation>();

  constructor(
    private readonly supervisor: Supervisor,
    private readonly projectPolicy: Grant | string,
  ) {}

  /** Register this server's handler on a transport whose authenticator is `authenticator()`. */
  async listen(transport: IpcServerTransport): Promise<IpcEndpointInfo> {
    return transport.listen((message, context) => this.handle(message, context));
  }

  /** The receiver-side authenticator the transport consults for every request. */
  authenticator() {
    return (request: IpcRequest, presentation: IpcPresentation, peer: IpcPeerIdentity) =>
      this.authenticate(request, presentation, peer);
  }

  private async authenticate(
    request: IpcRequest,
    presentation: IpcPresentation,
    peer: IpcPeerIdentity,
  ): Promise<IpcAuthority | undefined> {
    if (!peer.sameUser) return undefined;
    let authority: IpcAuthority | undefined;
    if (request.op === "run") {
      // A top-level caller's ceiling is derived at the receiver from the attested host
      // integration (spec 7.6); a credential-less request is never a fresh caller.
      const ceiling = this.supervisor.resolveHostCeiling(presentation.hostEvidence);
      if (ceiling) authority = { kind: "creator", grant: asAuthorityGrant(ceiling) };
    } else if (request.op === "create-child") {
      const cred = this.supervisor.credentialRegistry().verifyChildCredential(presentation.childCredential);
      if (cred) authority = { kind: "child", parentRunId: cred.parentRunId, grant: asAuthorityGrant(cred.ceiling) };
    } else {
      const runId = (request.params as { runId?: unknown } | null)?.runId;
      if (typeof runId === "string" && this.supervisor.verifyRunCapability(runId, presentation.runCapability)) {
        const grant = this.supervisor.runGrant(runId) ?? this.supervisor.resolvedGrantFallback();
        authority = {
          kind: "owner", runId, grant: asAuthorityGrant(grant),
          ...(presentation.humanEvidence?.trim() ? { humanIdentity: presentation.humanEvidence } : {}),
        };
      }
    }
    if (authority) this.presentations.set(request.id, presentation);
    return authority;
  }

  private async handle(message: IpcRequest, context: IpcRequestContext): Promise<IpcReply> {
    const presentation = this.presentations.get(message.id);
    this.presentations.delete(message.id);
    const params = (message.params ?? {}) as Record<string, unknown>;
    try {
      switch (message.op) {
        case "run":
          return await this.handleRun(message, context, params);
        case "create-child":
          return await this.handleChild(message, context, params, presentation);
        case "status": {
          const card = this.supervisor.status(String(params["runId"]), presentation!.runCapability!);
          return reply(message.id, card);
        }
        case "result": {
          const wait = params["wait"] === true;
          if (wait && context.authority.kind === "owner") {
            // Stream the current card before the final result (spec 8.2/8.3).
            try { await context.progress(this.supervisor.status(context.authority.runId, presentation!.runCapability!)); }
            catch { /* progress is best-effort and only on the waiting route */ }
          }
          const result = await this.supervisor.result(String(params["runId"]), presentation!.runCapability!, { wait });
          return reply(message.id, result);
        }
        case "stop": {
          const stopped = await this.supervisor.stop(String(params["runId"]), presentation!.runCapability!);
          return reply(message.id, stopped);
        }
        case "answer": {
          const result = this.supervisor.answerQuestion({
            runId: String(params["runId"]), opId: String(params["opId"]),
            revision: String(params["revision"]), humanIdentity: presentation!.humanEvidence!,
            runCapabilityToken: presentation!.runCapability!, answer: params["answer"],
          });
          return reply(message.id, result);
        }
        case "approve": {
          const action: GateAction = params["action"] === "deny" ? "deny" : "approve";
          const result = this.supervisor.decideGate(action, {
            runId: String(params["runId"]), opId: String(params["opId"]),
            revision: String(params["revision"]), humanIdentity: presentation!.humanEvidence!,
            runCapabilityToken: presentation!.runCapability!,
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
    const request: Omit<RunRequest, "callerGrant" | "capability" | "onCreated"> = {
      script: String(p.script), scriptId: String(p.scriptId), driverId: String(p.driverId),
      args: p.args ?? null, ...(p.requestedGrant ? { requestedGrant: p.requestedGrant } : {}),
    };
    const created = await this.supervisor.createDetachedRun(request, this.projectPolicy, {
      ceiling: context.authority.grant,
      deliver: (handoff) => context.handoff!.deliver({ runId: handoff.runId, runCapability: handoff.runCapability }),
    });
    return reply(message.id, { runId: created.runId });
  }

  private async handleChild(
    message: IpcRequest,
    context: IpcRequestContext,
    params: Record<string, unknown>,
    presentation: IpcPresentation | undefined,
  ): Promise<IpcReply> {
    if (context.authority.kind !== "child" || !context.handoff) {
      return fail(message.id, "unauthorized", "child creation requires a child credential and a private channel",
        "present the parent-bound child credential and a private control descriptor");
    }
    const p = params as RunParams;
    const request = {
      script: String(p.script), scriptId: String(p.scriptId), driverId: String(p.driverId),
      args: p.args ?? null, ...(p.requestedGrant ? { requestedGrant: p.requestedGrant } : {}),
    } as Omit<RunRequest, "callerGrant" | "parentRunId" | "childCredentialDigest" | "capability" | "onCreated">;
    const created = await this.supervisor.createDetachedChild(
      presentation?.childCredential,
      request,
      this.projectPolicy,
      (handoff) => context.handoff!.deliver({ runId: handoff.runId, runCapability: handoff.runCapability }),
    );
    return reply(message.id, { runId: created.runId });
  }
}
