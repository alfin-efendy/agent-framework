// The authenticated same-user local control-channel transport (spec section 8.1).
//
// This module implements the wave-1 IPC seams (`@afw/workflow/src/contracts/ipc.ts`)
// and the one versioned codec/disk format (`@afw/schemas`): one framing
// (`FrameDecoder` over `encode/decodeIpcFrame`), the same-user gate and
// receiver-authority injection (`identity`), the per-request private reply/handoff
// channel (`session`), and an offline in-process endpoint pair (`in-process`).
// The on-disk run registry and its reader/writer are the wave-1 contract
// `@afw/workflow/src/contracts/run-registry.ts`, shared unchanged by the daemon
// and clients. The workflow barrel re-export is the wave-2 integration task's.

export { FrameDecoder, decodeIpcFrame, encodeIpcFrame } from "./framing.ts";
export type { IpcFrame } from "./framing.ts";

export { localUser } from "./identity.ts";
export type { ServerAuthenticator } from "./identity.ts";

export { serveFramedRequest } from "./session.ts";
export type { RequestLink } from "./session.ts";

export { createInProcessServer } from "./in-process.ts";
export type { InProcessServer, InProcessServerConfig, InProcessClientOptions } from "./in-process.ts";

export { createOsLocalTransport } from "./os-local.ts";
export type {
  OsLocalTransport, OsLocalTransportConfig, OsLocalConnectOptions, SessionResolver, VerifiedLocalPeer, BoundHumanVerifier,
} from "./os-local.ts";

import type { AddressableIpcTransport, IpcClientTransport } from "../contracts/ipc.ts";
import type { RunRegistryReader } from "../contracts/run-registry.ts";

/** Dial the address published by the supervisor. Wave 4 supplies the OS transport. */
export async function attachRegisteredRun(registry: RunRegistryReader, runId: string,
  transport: AddressableIpcTransport | undefined): Promise<IpcClientTransport> {
  if (transport?.kind !== "os-local") throw new Error("An OS-backed local transport is required");
  const entry = await registry.get(runId);
  if (!entry || !entry.controlAddress || entry.controlAddress.startsWith("afw-ipc-inproc:")) {
    throw new Error("Run has no addressable control endpoint");
  }
  return transport.connect({ address: entry.controlAddress });
}
