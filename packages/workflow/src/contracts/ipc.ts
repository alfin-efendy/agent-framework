// The authenticated local control-channel seams (spec 8.1).
//
// Clients (CLI, library) and the detached supervisor talk over an authenticated
// local control channel restricted to the SAME OS user. The transport (W2-IPC)
// implements these interfaces; the CLI/library are clients and the supervisor is
// the server; none of them construct an in-process supervisor. Bearer material
// (the run capability) travels only on the private reply/handoff channel and is
// kept out of argv, shell text, MCP headers, model-visible content, journals and
// logs (spec 8.1). PURE TypeScript — no schema import; the concrete message bodies
// agree with the IPC message shapes published by W1-SCHEMAS by shape, not import.

/** A control-channel request: a correlation id, a method and opaque params. */
export interface IpcRequest {
  /** A correlation id unique on the connection. */
  readonly id: string;
  /** The control method name (e.g. `run`, `status`, `result`, `stop`, `resume`). */
  readonly method: string;
  /** The method params (opaque to the transport). */
  readonly params?: unknown;
}

/** A control-channel reply correlated by `id`. */
export type IpcReply =
  | { readonly id: string; readonly ok: true; readonly result?: unknown }
  | {
      readonly id: string;
      readonly ok: false;
      readonly error: { readonly code: string; readonly message: string };
    };

/**
 * The authenticated peer identity the server derives from the OS, NEVER from a
 * request field (spec 7.6: a request field cannot designate a trusted route). A
 * connection whose peer is not the same OS user is refused.
 */
export interface IpcPeerIdentity {
  /** True only when the peer is the same OS user as the supervisor. */
  readonly sameUser: boolean;
  /** The non-secret OS user label (for the registry/report, never a credential). */
  readonly user: string;
}

/** Discovery metadata for reaching an endpoint (never bearer material, spec 8.1). */
export interface IpcEndpointInfo {
  /** The transport address a same-user client connects to (discovery only). */
  readonly address: string;
}

/** The client side of the authenticated control channel. */
export interface IpcClientTransport {
  /** Connect to the endpoint; rejects if the same-user authentication fails. */
  connect(): Promise<void>;
  /** Send one request and await its correlated reply. */
  request(message: IpcRequest): Promise<IpcReply>;
  /** Subscribe to server-pushed notifications (e.g. `result --wait` progress). */
  onNotification(listener: (notification: IpcNotification) => void): void;
  /** Close the connection. */
  close(): Promise<void>;
}

/** A server-pushed notification (progress for `workflow_result { wait }`, spec 8.3). */
export interface IpcNotification {
  /** The run the notification concerns. */
  readonly runId: string;
  /** The notification method (e.g. `progress`). */
  readonly method: string;
  /** The notification payload (opaque to the transport). */
  readonly params?: unknown;
}

/** The handler a server registers for incoming requests. */
export type IpcRequestHandler = (
  message: IpcRequest,
  peer: IpcPeerIdentity,
) => Promise<IpcReply>;

/** The server side of the authenticated control channel. */
export interface IpcServerTransport {
  /** Begin listening with the given handler; returns the discovery endpoint. */
  listen(handler: IpcRequestHandler): Promise<IpcEndpointInfo>;
  /** Push a notification to the client(s) watching a run. */
  notify(notification: IpcNotification): Promise<void>;
  /** Stop listening and close all connections. */
  close(): Promise<void>;
}

/**
 * The run id + capability a creating surface receives at creation (spec 8.1).
 * `capability` is bearer material: it is delivered ONLY on the private control
 * channel and never reaches model-visible tool content, argv, shell or logs.
 */
export interface RunHandoff {
  readonly runId: string;
  readonly capability: string;
}

/**
 * The private, authenticated reply channel that carries the run capability to the
 * creator and, on an inherited private pipe, to one explicitly chosen second
 * control client (spec 8.1). The channel is verified at creation; if private
 * authority cannot be delivered, creation is refused before dispatch.
 */
export interface PrivateControlChannel {
  /** Deliver the run id + capability to the authenticated creator. */
  deliver(handoff: RunHandoff): Promise<void>;
}
