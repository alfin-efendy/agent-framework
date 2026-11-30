// An offline, in-process pair of control-channel endpoints (spec section 8.1).
//
// One server, many clients, wired through memory rather than a socket, so the
// authenticated-channel semantics are exercised without any OS transport: the
// same-user gate, request/reply correlation, streamed progress on a waiting
// `result`, the private creation handoff, and a transferred capability presented
// by a second client. Bearer material (a run capability) is presented out of
// band as `IpcPresentation` and delivered on the private descriptor; it never
// enters a frame, argv, shell text or log. A process-backed transport (wave 3/4)
// reuses `serveFramedRequest` and `FrameDecoder` so its framing and auth match.

import { randomUUID } from "node:crypto";
import { encodeIpcFrame } from "@afw/schemas";
import type {
  IpcClientTransport, IpcEndpointInfo, IpcNotification, IpcPeerIdentity, IpcPresentation,
  IpcReply, IpcRequest, IpcRequestHandler, IpcServerTransport, PrivateControlChannel, RunHandoff,
} from "../contracts/ipc.ts";
import { FrameDecoder } from "./framing.ts";
import { localPeer } from "./identity.ts";
import type { ServerAuthenticator } from "./identity.ts";
import { serveFramedRequest } from "./session.ts";

export interface InProcessServerConfig {
  /** Maps a request's out-of-band presentation to the receiver's authority, or denies. */
  readonly authenticate: ServerAuthenticator;
  /** The peer identity observed for connections that do not override it (defaults to same-user). */
  readonly peer?: IpcPeerIdentity;
}

export interface InProcessClientOptions {
  /** Override the peer identity the server observes for this one connection. */
  readonly peer?: IpcPeerIdentity;
  /**
   * The creating client's private control descriptor. The supervisor delivers
   * the minted run capability here, out of band; absent means a creating request
   * is refused before dispatch (`private-handoff-unavailable`).
   */
  readonly privateDescriptor?: (pair: RunHandoff) => Promise<void>;
}

export interface InProcessServer extends IpcServerTransport {
  /** Open a new in-process client bound to this server. */
  openClient(options?: InProcessClientOptions): IpcClientTransport;
}

interface Pending {
  resolve(reply: IpcReply): void;
  reject(error: unknown): void;
  readonly onProgress: ((notification: IpcNotification) => void) | undefined;
}

export function createInProcessServer(config: InProcessServerConfig): InProcessServer {
  const address = `afw-ipc-inproc:${randomUUID()}`;
  let handler: IpcRequestHandler | undefined;
  let serverClosed = false;

  function openClient(options: InProcessClientOptions = {}): IpcClientTransport {
    const peer = options.peer ?? config.peer ?? localPeer();
    const privateDescriptor = options.privateDescriptor;
    const decoder = new FrameDecoder();
    const pending = new Map<string, Pending>();
    let connected = false;
    let clientClosed = false;

    // Server -> client byte path: reassemble frames and route each by its id.
    function feed(bytes: Uint8Array): void {
      for (const frame of decoder.push(bytes)) {
        const entry = pending.get(frame.id);
        if (!entry) continue;
        if ("kind" in frame && frame.kind === "progress") {
          entry.onProgress?.(frame);
        } else if ("ok" in frame) {
          pending.delete(frame.id);
          entry.resolve(frame);
        }
      }
    }

    async function process(id: string, frame: Uint8Array, presentation: IpcPresentation): Promise<void> {
      const entry = pending.get(id);
      if (!entry) return;
      if (serverClosed || !handler) {
        pending.delete(id);
        entry.reject(new Error("control server is not listening"));
        return;
      }
      const link = {
        peer,
        presentation,
        authenticate: config.authenticate,
        send: async (bytes: Uint8Array): Promise<void> => { feed(bytes); },
        prepareHandoff: async (): Promise<PrivateControlChannel | undefined> =>
          privateDescriptor ? { deliver: (pair: RunHandoff) => privateDescriptor(pair) } : undefined,
      };
      try {
        feed(await serveFramedRequest(frame, link, handler));
      } catch (error) {
        if (pending.delete(id)) entry.reject(error);
      }
    }

    return {
      async connect(): Promise<void> {
        if (clientClosed) throw new Error("control client is closed");
        connected = true;
      },
      request(message: IpcRequest, presentation: IpcPresentation,
        onProgress?: (notification: IpcNotification) => void): Promise<IpcReply> {
        if (clientClosed) return Promise.reject(new Error("control client is closed"));
        if (!connected) return Promise.reject(new Error("control client is not connected"));
        if (pending.has(message.id)) return Promise.reject(new Error("duplicate request correlation id"));
        let frame: Uint8Array;
        try {
          frame = encodeIpcFrame(message);
        } catch (error) {
          return Promise.reject(error);
        }
        const reply = new Promise<IpcReply>((resolve, reject) => {
          pending.set(message.id, { resolve, reject, onProgress });
        });
        queueMicrotask(() => { void process(message.id, frame, presentation); });
        return reply;
      },
      async close(): Promise<void> {
        clientClosed = true;
        connected = false;
        for (const [id, entry] of pending) {
          pending.delete(id);
          entry.reject(new Error("control client is closed"));
        }
      },
    };
  }

  return {
    async listen(requestHandler: IpcRequestHandler): Promise<IpcEndpointInfo> {
      if (serverClosed) throw new Error("control server is closed");
      if (handler) throw new Error("control server is already listening");
      handler = requestHandler;
      return { address };
    },
    async close(): Promise<void> {
      serverClosed = true;
      handler = undefined;
    },
    openClient,
  };
}
