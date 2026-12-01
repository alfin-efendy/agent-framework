// The server-side per-request session: build the authenticated request channel
// for one framed request and run it through the wave-1 `receiveIpcRequest`
// contract (spec section 8.1). Any server transport (the in-process pair here,
// a process-backed socket later) reuses this; it is the single place the
// same-user gate, the receiver-derived authority and the private reply/handoff
// channel are assembled, so every transport enforces them identically.

import { receiveIpcRequest } from "../contracts/ipc.ts";
import type {
  IpcPeerIdentity, IpcPresentation, IpcRequest, IpcRequestChannel, IpcRequestHandler, PrivateControlChannel,
} from "../contracts/ipc.ts";
import type { ServerAuthenticator } from "./identity.ts";

/**
 * Everything one framed request needs from its transport connection. `send`
 * relays a server-to-client frame (progress) on the public reply path;
 * `prepareHandoff` attests the creating client's private control descriptor and
 * is absent when the client designated none (creation then refuses fail-closed).
 */
export interface RequestLink {
  readonly peer: IpcPeerIdentity;
  readonly signal?: AbortSignal;
  /** Out-of-band caller evidence presented on this authenticated connection; never framed. */
  readonly presentation: IpcPresentation;
  readonly authenticate: ServerAuthenticator;
  send(bytes: Uint8Array): Promise<void>;
  prepareHandoff(): Promise<PrivateControlChannel | undefined>;
}

/**
 * Execute one framed request against its connection. The returned bytes are the
 * single reply frame to write back to the client; progress frames are emitted
 * through `link.send` while the handler runs, and the private creation handoff
 * travels only on `link.prepareHandoff`'s descriptor — never on the reply path.
 */
export function serveFramedRequest(
  frame: Uint8Array, link: RequestLink, handler: IpcRequestHandler,
): Promise<Uint8Array> {
  const channel: IpcRequestChannel = {
    peer: link.peer,
    ...(link.signal ? { signal: link.signal } : {}),
    verify: (request: IpcRequest) => link.authenticate(request, link.presentation, link.peer),
    prepareHandoff: () => link.prepareHandoff(),
    send: (bytes: Uint8Array) => link.send(bytes),
  };
  return receiveIpcRequest(frame, channel, handler);
}
