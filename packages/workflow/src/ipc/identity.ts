// Same-user authentication for the local control channel (spec section 8.1).
//
// The channel is restricted to the OS user that owns the supervisor. A real
// transport derives `sameUser` from the connecting peer's OS credentials (the
// socket/pipe owner); `receiveIpcRequest` refuses any peer whose `sameUser` is
// false before a handler runs. Mapping a presented capability to the receiver's
// authority is a supervisor concern, injected here as `ServerAuthenticator` so
// the transport never holds the credential registry itself.

import * as os from "node:os";
import type { IpcAuthority, IpcPeerIdentity, IpcPresentation, IpcRequest } from "../contracts/ipc.ts";

/**
 * Resolve the receiver's authority for one request from its out-of-band
 * presentation (never from the frame body). Returns `undefined` to deny. The
 * concrete implementation (the supervisor's credential registry) is wired at
 * composition; the transport only forwards to it.
 */
export type ServerAuthenticator = (
  request: IpcRequest,
  presentation: IpcPresentation,
  peer: IpcPeerIdentity,
) => Promise<IpcAuthority | undefined>;

/** The current OS user; the control channel admits only this identity. */
export function localUser(): string {
  try {
    return os.userInfo().username;
  } catch {
    return "";
  }
}

/** The same-user local peer identity — the only peer a local transport authenticates. */
export function localPeer(): IpcPeerIdentity {
  return { sameUser: true, user: localUser() };
}
