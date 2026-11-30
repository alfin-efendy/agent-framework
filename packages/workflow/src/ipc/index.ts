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

export { localPeer, localUser } from "./identity.ts";
export type { ServerAuthenticator } from "./identity.ts";

export { serveFramedRequest } from "./session.ts";
export type { RequestLink } from "./session.ts";

export { createInProcessServer } from "./in-process.ts";
export type { InProcessServer, InProcessServerConfig, InProcessClientOptions } from "./in-process.ts";
