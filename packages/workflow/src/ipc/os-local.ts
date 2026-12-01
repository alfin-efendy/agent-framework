// The authenticated OS-local control-channel transport (spec section 8.1/8.4).
//
// This is the real cross-PROCESS backing for the detached supervisor: a named pipe
// on Windows (`\\.\pipe\...`) and a unix-domain socket on Linux, dialed over
// `node:net` (whose named-pipe/unix-socket support Bun implements). It reuses the
// ONE framing (`encode/decodeIpcFrame`) and the ONE request session
// (`serveFramedRequest`) the in-process pair uses, so the same-user gate, the
// receiver-derived authority, the streamed progress and the private creation handoff
// are enforced identically on a socket as in memory. No second authority model is
// introduced.
//
// Two lanes are multiplexed on the one connection, each a length-prefixed message
// `[1 byte lane][4 byte big-endian length][payload]`:
//
//   - the PUBLIC lane carries the canonical request/reply/progress frames and is
//     bearer-free (a wire observer sees only public data), and
//   - the PRIVATE lane carries the out-of-band material the authenticated channel
//     is allowed to carry — the per-request `IpcPresentation` (the run capability,
//     child credential, human and host evidence) and the private creation handoff
//     (the minted run capability) — so bearer material never enters a public frame,
//     argv, shell text or a log, exactly as the in-process pair guarantees.
//
// SAME-USER GATE: the endpoint is created under the same-user-only namespace (a
// named-pipe default DACL / a unix socket the owner creates), so an accepted peer is
// the same OS user; `receiveIpcRequest` still refuses any peer whose `sameUser` is
// false before a handler runs. OS peer-credential verification beyond the endpoint
// restriction (SO_PEERCRED / the pipe client token) is a wave-6 hardening item.
//
// CONNECTION-BOUND SESSION (spec 7.6/9.3): a connecting client presents its host
// attestation ONCE at connect; the listener resolves it — through the trusted
// composition's `resolveSession`, never a self-asserted request string — into the
// connection-bound `IpcPeerSession` the receiver derives the host ceiling and the
// interactive human identity from. A connection that attests nothing carries no
// session and is refused a top-level ceiling / producing reader grant.

import { randomUUID } from "node:crypto";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { MAX_IPC_PAYLOAD_BYTES } from "@afw/schemas";
import type {
  AddressableIpcTransport, IpcClientTransport, IpcEndpointInfo, IpcNotification, IpcPeerIdentity,
  IpcPeerSession, IpcPresentation, IpcReply, IpcRequest, IpcRequestHandler, PrivateControlChannel, RunHandoff,
} from "../contracts/ipc.ts";
import { decodeIpcFrame, encodeIpcFrame } from "./framing.ts";
import { localUser } from "./identity.ts";
import type { ServerAuthenticator } from "./identity.ts";
import { serveFramedRequest } from "./session.ts";

const LANE_PUBLIC = 0;
const LANE_PRIVATE = 1;
const HEADER_BYTES = 5; // 1 lane byte + 4 big-endian length bytes

/** Resolve a connection's host attestation into its connection-bound session (or none). */
export type SessionResolver = (hostEvidence: string | undefined) => IpcPeerSession | undefined;

export interface OsLocalTransportConfig {
  /**
   * An explicit endpoint address to listen on. When absent the listener CHOOSES one
   * (a fresh same-user named pipe / unix socket) and publishes it from `listen` — the
   * registry's discovery address is then the real endpoint, never a pre-guessed name.
   */
  readonly address?: string;
  /** The directory unix sockets are created under (Linux); defaults to the OS temp dir. */
  readonly socketDir?: string;
}

/** The OS-local transport, with a late-bound session resolver (the daemon supplies it). */
export interface OsLocalTransport extends AddressableIpcTransport {
  /**
   * Late-bind the resolver that turns a connection's host attestation into its
   * connection-bound session. The daemon calls this once the supervisor exists, so the
   * transport can be constructed (and injected) before the supervisor it serves.
   */
  bindSessionResolver(resolve: SessionResolver): void;
}

/** A client connection's creation-time options (the second client dials without them). */
export interface OsLocalConnectOptions {
  /** The connection-level host attestation resolved into the connection-bound session. */
  readonly hostEvidence?: string;
  /** The creating client's private descriptor the minted run capability is delivered on. */
  readonly privateDescriptor?: (pair: RunHandoff) => Promise<void>;
}

/** Frame one lane message: `[lane][4-byte big-endian length][payload]`. */
function frameLane(lane: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(HEADER_BYTES + payload.length);
  out[0] = lane;
  new DataView(out.buffer).setUint32(1, payload.length);
  out.set(payload, HEADER_BYTES);
  return out;
}

const encodeJson = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));
const decodeJson = (bytes: Uint8Array): unknown => JSON.parse(new TextDecoder().decode(bytes));

/**
 * Reassemble lane messages from an arbitrarily chunked byte stream; `push` returns
 * every message now fully buffered, in order, retaining a partial trailing message.
 */
class LaneReader {
  #header = new Uint8Array(HEADER_BYTES);
  #headerLen = 0;
  #body: Uint8Array | null = null;
  #bodyLen = 0;
  #lane = 0;

  push(chunk: Uint8Array): Array<{ lane: number; payload: Uint8Array }> {
    const out: Array<{ lane: number; payload: Uint8Array }> = [];
    let cursor = 0;
    while (cursor < chunk.length) {
      if (this.#body === null) {
        const take = Math.min(HEADER_BYTES - this.#headerLen, chunk.length - cursor);
        this.#header.set(chunk.subarray(cursor, cursor + take), this.#headerLen);
        this.#headerLen += take;
        cursor += take;
        if (this.#headerLen < HEADER_BYTES) break;
        this.#lane = this.#header[0]!;
        const length = new DataView(this.#header.buffer).getUint32(1);
        if (length > MAX_IPC_PAYLOAD_BYTES) throw new Error("invalid IPC lane length");
        this.#body = new Uint8Array(length);
        this.#bodyLen = 0;
        if (length === 0) { out.push({ lane: this.#lane, payload: this.#body }); this.#resetFrame(); }
      } else {
        const take = Math.min(this.#body.length - this.#bodyLen, chunk.length - cursor);
        this.#body.set(chunk.subarray(cursor, cursor + take), this.#bodyLen);
        this.#bodyLen += take;
        cursor += take;
        if (this.#bodyLen === this.#body.length) { out.push({ lane: this.#lane, payload: this.#body }); this.#resetFrame(); }
      }
    }
    return out;
  }

  #resetFrame(): void {
    this.#headerLen = 0;
    this.#body = null;
    this.#bodyLen = 0;
  }
}

/** Choose a fresh same-user endpoint address when the caller supplied none. */
function defaultAddress(config: OsLocalTransportConfig): string {
  if (config.address) return config.address;
  const id = randomUUID();
  if (process.platform === "win32") return `\\\\.\\pipe\\afw-ctl-${id}`;
  const dir = config.socketDir ?? path.join(os.tmpdir(), "afw-ctl");
  mkdirSync(dir, { recursive: true });
  return path.join(dir, `afw-${id}.sock`);
}

/**
 * Create an OS-local authenticated control transport. The same instance both listens
 * (for the daemon) and dials (for a client), so its framing and authority are one.
 */
export function createOsLocalTransport(config: OsLocalTransportConfig = {}): OsLocalTransport {
  let resolveSession: SessionResolver = () => undefined;
  let server: net.Server | undefined;
  const openSockets = new Set<net.Socket>();

  return {
    kind: "os-local",

    bindSessionResolver(resolve: SessionResolver): void {
      resolveSession = resolve;
    },

    async listen(handler: IpcRequestHandler, authenticate?: ServerAuthenticator): Promise<IpcEndpointInfo> {
      if (!authenticate) throw new Error("the OS-local control server requires a receiver authenticator");
      if (server) throw new Error("control server is already listening");
      const address = defaultAddress(config);
      // A stale unix socket file (from a crashed prior run) blocks bind; a named pipe has no file.
      if (process.platform !== "win32" && existsSync(address)) rmSync(address, { force: true });

      server = net.createServer((socket) => {
        openSockets.add(socket);
        socket.on("close", () => openSockets.delete(socket));
        socket.on("error", () => socket.destroy());
        const reader = new LaneReader();
        const presentations = new Map<string, IpcPresentation>();
        let session: IpcPeerSession | undefined;
        let clientWantsHandoff = false;
        const peerBase: IpcPeerIdentity = { sameUser: true, user: localUser() };

        const writePublic = (bytes: Uint8Array): void => { socket.write(frameLane(LANE_PUBLIC, bytes)); };
        const writePrivate = (value: unknown): void => { socket.write(frameLane(LANE_PRIVATE, encodeJson(value))); };

        const handlePublic = async (payload: Uint8Array): Promise<void> => {
          let id: string;
          try { id = decodeIpcFrame(payload).id; } catch { return; }
          const presentation = presentations.get(id) ?? {};
          presentations.delete(id);
          const peer: IpcPeerIdentity = session ? { ...peerBase, session } : peerBase;
          // The creating client declared at connect whether it designated a private
          // descriptor; absent, creation is refused `private-handoff-unavailable`.
          const canHandoff = clientWantsHandoff;
          const link = {
            peer,
            presentation,
            authenticate,
            send: async (bytes: Uint8Array): Promise<void> => { writePublic(bytes); },
            prepareHandoff: async (): Promise<PrivateControlChannel | undefined> =>
              canHandoff ? { deliver: async (pair: RunHandoff): Promise<void> => { writePrivate({ t: "handoff", pair }); } } : undefined,
          };
          try { writePublic(await serveFramedRequest(payload, link, handler)); } catch { /* drop a failed request */ }
        };

        const handlePrivate = (payload: Uint8Array): void => {
          let msg: { t?: string; hostEvidence?: string; canHandoff?: boolean; id?: string; presentation?: IpcPresentation };
          try { msg = decodeJson(payload) as typeof msg; } catch { return; }
          if (msg.t === "connect") {
            session = resolveSession(msg.hostEvidence);
            clientWantsHandoff = msg.canHandoff === true;
          } else if (msg.t === "pres" && typeof msg.id === "string") {
            presentations.set(msg.id, msg.presentation ?? {});
          }
        };

        socket.on("data", (chunk: Buffer) => {
          let messages: Array<{ lane: number; payload: Uint8Array }>;
          try { messages = reader.push(new Uint8Array(chunk)); } catch { socket.destroy(); return; }
          for (const { lane, payload } of messages) {
            if (lane === LANE_PRIVATE) handlePrivate(payload);
            else void handlePublic(payload);
          }
        });
      });

      await new Promise<void>((resolve, reject) => {
        server!.once("error", reject);
        server!.listen(address, () => { server!.off("error", reject); resolve(); });
      });
      return { address };
    },

    async connect(endpoint: IpcEndpointInfo, options: OsLocalConnectOptions = {}): Promise<IpcClientTransport> {
      const socket = net.connect(endpoint.address);
      await new Promise<void>((resolve, reject) => {
        socket.once("connect", resolve);
        socket.once("error", reject);
      });
      socket.on("error", () => socket.destroy());

      const reader = new LaneReader();
      const privateDescriptor = options.privateDescriptor;
      interface Pending {
        readonly localId: string;
        resolve(reply: IpcReply): void;
        reject(error: unknown): void;
        readonly onProgress: ((notification: IpcNotification) => void) | undefined;
      }
      const pending = new Map<string, Pending>();
      const localIds = new Set<string>();
      let closed = false;

      const writePublic = (bytes: Uint8Array): void => { socket.write(frameLane(LANE_PUBLIC, bytes)); };
      const writePrivate = (value: unknown): void => { socket.write(frameLane(LANE_PRIVATE, encodeJson(value))); };

      const routePublic = (payload: Uint8Array): void => {
        let frame: ReturnType<typeof decodeIpcFrame>;
        try { frame = decodeIpcFrame(payload); } catch { return; }
        const entry = pending.get(frame.id);
        if (!entry) return;
        if ("kind" in frame && frame.kind === "progress") {
          entry.onProgress?.({ ...frame, id: entry.localId });
        } else if ("ok" in frame) {
          pending.delete(frame.id);
          localIds.delete(entry.localId);
          entry.resolve({ ...frame, id: entry.localId });
        }
      };
      const routePrivate = (payload: Uint8Array): void => {
        let msg: { t?: string; pair?: RunHandoff };
        try { msg = decodeJson(payload) as typeof msg; } catch { return; }
        if (msg.t === "handoff" && msg.pair && privateDescriptor) void privateDescriptor(msg.pair);
      };

      socket.on("data", (chunk: Buffer) => {
        let messages: Array<{ lane: number; payload: Uint8Array }>;
        try { messages = reader.push(new Uint8Array(chunk)); } catch { socket.destroy(); return; }
        for (const { lane, payload } of messages) {
          if (lane === LANE_PRIVATE) routePrivate(payload);
          else routePublic(payload);
        }
      });
      socket.on("close", () => {
        closed = true;
        for (const entry of pending.values()) entry.reject(new Error("control connection is closed"));
        pending.clear();
        localIds.clear();
      });

      // Present the connection-level host attestation ONCE, before any request.
      writePrivate({ t: "connect", ...(options.hostEvidence ? { hostEvidence: options.hostEvidence } : {}), canHandoff: Boolean(privateDescriptor) });

      return {
        async connect(): Promise<void> { /* the socket is already connected */ },
        request(message: IpcRequest, presentation: IpcPresentation,
          onProgress?: (notification: IpcNotification) => void): Promise<IpcReply> {
          if (closed) return Promise.reject(new Error("control client is closed"));
          const localId = message.id;
          if (typeof localId !== "string" || !localId.trim()) return Promise.reject(new Error("invalid request correlation id"));
          if (localIds.has(localId)) return Promise.reject(new Error("duplicate request correlation id"));
          const wireId = randomUUID();
          let frame: Uint8Array;
          try {
            frame = encodeIpcFrame({ ...message, id: wireId });
            // The public frame carries no bearer material (it is presented on the private lane).
            const publicText = new TextDecoder().decode(frame.subarray(4));
            if (Object.values(presentation).some((value) => value && (publicText.includes(value) || localId.includes(value)))) {
              throw new Error("private presentation in public request");
            }
          } catch (error) {
            return Promise.reject(error);
          }
          const reply = new Promise<IpcReply>((resolve, reject) => {
            localIds.add(localId);
            pending.set(wireId, { localId, resolve, reject, onProgress });
          });
          // The presentation is sent on the private lane FIRST, so the listener has it
          // when it processes the public request frame that follows (order is preserved).
          writePrivate({ t: "pres", id: wireId, presentation });
          writePublic(frame);
          return reply;
        },
        async close(): Promise<void> {
          closed = true;
          socket.destroy();
          for (const entry of pending.values()) entry.reject(new Error("control client is closed"));
          pending.clear();
          localIds.clear();
        },
      };
    },

    async close(): Promise<void> {
      for (const socket of openSockets) socket.destroy();
      openSockets.clear();
      if (server) {
        const closing = server;
        server = undefined;
        await new Promise<void>((resolve) => closing.close(() => resolve()));
      }
    },
  };
}
