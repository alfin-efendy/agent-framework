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
  IpcClientTransport, IpcEndpointInfo, IpcNotification, IpcPeerIdentity, IpcPeerSession, IpcPresentation,
  IpcReply, IpcRequest, IpcRequestHandler, IpcServerTransport, PrivateControlChannel, RunHandoff,
} from "../contracts/ipc.ts";
import { FrameDecoder } from "./framing.ts";
import { localUser } from "./identity.ts";
import type { ServerAuthenticator } from "./identity.ts";
import { serveFramedRequest } from "./session.ts";

export interface InProcessServerConfig {
  /** Maps a request's out-of-band presentation to the receiver's authority, or denies. */
  readonly authenticate: ServerAuthenticator;
  /** Observe copies of public wire frames for offline transport tests. */
  readonly observeFrame?: (frame: Uint8Array) => void;
  /** The peer identity observed for connections that do not override it (defaults to same-user). */
  readonly peer?: IpcPeerIdentity;
  /**
   * The source of the transport's OWN wire correlation ids (default: a random UUID per request); it must
   * return a fresh id on every call. A test supplies one to prove that no check reads generated material.
   */
  readonly wireIds?: () => string;
}

export interface InProcessClientOptions {
  /** Override the peer identity the server observes for this one connection. */
  readonly peer?: IpcPeerIdentity;
  /**
   * The connection-bound session a real transport installs after authenticating the
   * peer (the attested host ceiling and the trusted interactive human verifier). The
   * in-process pair has no OS-level connection authentication, so the trusted
   * composition (or a test acting as it) supplies the session here; the receiver then
   * derives the host ceiling and the human identity from it, never from a
   * self-asserted request string (spec 7.6/9.3).
   */
  readonly session?: IpcPeerSession;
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

/**
 * Whether a bearer this client knows occurs in what the CALLER supplied: every string value and every
 * key of the request message (its own correlation id included), decoded — so a JSON escape cannot hide
 * one — as a substring. The inspection never covers material the transport generates itself (the wire
 * correlation id it attaches afterwards): a short value of hex characters would otherwise collide with
 * that random id. It is the OS-local transport's client rule, applied in the same order (the caller's
 * message is checked before its wire id is attached).
 */
function carriesBearer(message: unknown, bearers: ReadonlySet<string>): boolean {
  if (bearers.size === 0) return false;
  const values = [message];
  while (values.length > 0) {
    const item = values.pop();
    if (typeof item === "string") {
      for (const bearer of bearers) if (item.includes(bearer)) return true;
    } else if (Array.isArray(item)) {
      for (const child of item) values.push(child);
    } else if (item !== null && typeof item === "object") {
      for (const [key, child] of Object.entries(item)) values.push(key, child);
    }
  }
  return false;
}

interface Pending {
  readonly localId: string;
  resolve(reply: IpcReply): void;
  reject(error: unknown): void;
  readonly onProgress: ((notification: IpcNotification) => void) | undefined;
}

export function createInProcessServer(config: InProcessServerConfig): InProcessServer {
  const address = `afw-ipc-inproc:${randomUUID()}`;
  let handler: IpcRequestHandler | undefined;
  let serverClosed = false;
  const clients = new Set<() => void>();

  function openClient(options: InProcessClientOptions = {}): IpcClientTransport {
    const basePeer = options.peer ?? config.peer ?? { sameUser: true, user: localUser() };
    // Install the connection-bound session (if any) on the peer the receiver sees,
    // so the host ceiling and the interactive human are derived from the connection.
    const peer: IpcPeerIdentity = options.session ? { ...basePeer, session: options.session } : basePeer;
    const privateDescriptor = options.privateDescriptor;
    const decoder = new FrameDecoder();
    const pending = new Map<string, Pending>();
    const localIds = new Set<string>();
    // Every bearer this client knows: each value it presented and each run capability handed to it on its
    // private descriptor (the OS-local client keeps the same set). None may enter a public request.
    const bearers = new Set<string>();
    let connected = false;
    let clientClosed = false;

    function close() {
      clientClosed = true;
      connected = false;
      clients.delete(close);
      for (const entry of pending.values()) entry.reject(new Error("control connection is closed"));
      pending.clear();
      localIds.clear();
      bearers.clear();
    }

    // Server -> client byte path: reassemble frames and route each by its id.
    function feed(bytes: Uint8Array): void {
      if (clientClosed || serverClosed) throw new Error("control connection is closed");
      config.observeFrame?.(new Uint8Array(bytes));
      for (const frame of decoder.push(bytes)) {
        const entry = pending.get(frame.id);
        if (!entry) continue;
        if ("kind" in frame && frame.kind === "progress") {
          entry.onProgress?.({ ...frame, id: entry.localId });
        } else if ("ok" in frame) {
          pending.delete(frame.id);
          localIds.delete(entry.localId);
          entry.resolve({ ...frame, id: entry.localId });
        }
      }
    }

    async function process(id: string, frame: Uint8Array, presentation: IpcPresentation): Promise<void> {
      const entry = pending.get(id);
      if (!entry) return;
      if (serverClosed || !handler) {
        pending.delete(id);
        localIds.delete(entry.localId);
        entry.reject(new Error("control server is not listening"));
        return;
      }
      const link = {
        peer,
        presentation,
        authenticate: config.authenticate,
        send: async (bytes: Uint8Array): Promise<void> => { feed(bytes); },
        prepareHandoff: async (): Promise<PrivateControlChannel | undefined> =>
          privateDescriptor ? { deliver: async (pair: RunHandoff) => {
            if (clientClosed || serverClosed) throw new Error("control connection is closed");
            if (pair.runCapability) bearers.add(pair.runCapability);
            await privateDescriptor(pair);
          } } : undefined,
      };
      try {
        feed(await serveFramedRequest(frame, link, handler));
      } catch (error) {
        if (pending.delete(id)) {
          localIds.delete(entry.localId);
          entry.reject(error);
        }
      }
    }

    return {
      async connect(): Promise<void> {
        if (clientClosed || serverClosed) throw new Error("control client is closed");
        connected = true;
        clients.add(close);
      },
      request(message: IpcRequest, presentation: IpcPresentation,
        onProgress?: (notification: IpcNotification) => void): Promise<IpcReply> {
        if (clientClosed) return Promise.reject(new Error("control client is closed"));
        if (!connected) return Promise.reject(new Error("control client is not connected"));
        if (localIds.has(message.id)) return Promise.reject(new Error("duplicate request correlation id"));
        const localId = message.id;
        if (typeof localId !== "string" || !localId.trim()) return Promise.reject(new Error("invalid request correlation id"));
        // The leak check covers what the caller supplied, BEFORE the transport attaches its own random
        // wire id (which only the frame below carries).
        for (const value of Object.values(presentation)) if (typeof value === "string" && value) bearers.add(value);
        if (carriesBearer(message, bearers)) return Promise.reject(new Error("private presentation in public request"));
        const wireId = config.wireIds?.() ?? randomUUID();
        if (pending.has(wireId)) return Promise.reject(new Error("duplicate wire correlation id"));
        let frame: Uint8Array;
        try {
          frame = encodeIpcFrame({ ...message, id: wireId });
          config.observeFrame?.(new Uint8Array(frame));
        } catch (error) {
          return Promise.reject(error);
        }
        const reply = new Promise<IpcReply>((resolve, reject) => {
          localIds.add(localId);
          pending.set(wireId, { localId, resolve, reject, onProgress });
        });
        queueMicrotask(() => { void process(wireId, frame, presentation); });
        return reply;
      },
      async close(): Promise<void> {
        close();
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
      for (const close of clients) close();
      handler = undefined;
    },
    openClient,
  };
}
