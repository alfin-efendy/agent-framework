// The authenticated OS control channel uses two bounded lanes on one verified
// connection. Public envelopes use the shared IPC codec. Private messages carry
// proof, request presentations, and the capability receipt protocol.

import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { IPC_PROTOCOL, isRunId, MAX_IPC_PAYLOAD_BYTES } from "@afw/schemas";
import { resolveWorkRoot } from "../../../../scripts/env-bootstrap.ts";
import type {
  AddressableIpcTransport, IpcClientTransport, IpcEndpointInfo, IpcNotification, IpcPeerIdentity,
  IpcPeerSession, IpcPresentation, IpcReply, IpcRequestHandler, RunHandoff,
} from "../contracts/ipc.ts";
import { decodeIpcFrame, encodeIpcFrame } from "./framing.ts";
import type { ServerAuthenticator } from "./identity.ts";
import { linuxEndpoint } from "./local-linux.ts";
import type { LocalEndpoint, LocalStream } from "./local-stream.ts";
import { windowsEndpoint } from "./local-windows.ts";
import { serveFramedRequest } from "./session.ts";

const PUBLIC = 0;
const PRIVATE = 1;
const HEADER = 5;
const PRIVATE_LIMIT = 8 * 1024;
const MAX_IN_FLIGHT = 32;
const MAX_CONNECTIONS = 128;
const HANDSHAKE_TIMEOUT = 3_000;
const DEFAULT_RECEIPT_TIMEOUT = 5_000;
const CORRELATION = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const decoder = new TextDecoder("utf-8", { fatal: true });

export type VerifiedLocalPeer = Readonly<{ sameUser: true; user: string; pid: number; connectionId: string }>;
export type SessionResolver = (peer: VerifiedLocalPeer, proof: string | undefined) => IpcPeerSession | undefined;
export type HumanVerifier = NonNullable<IpcPeerIdentity["verifyHuman"]>;
export type BoundHumanVerifier = (peer: VerifiedLocalPeer, ...args: Parameters<HumanVerifier>) => ReturnType<HumanVerifier>;

export interface OsLocalTransportConfig {
  readonly address?: string;
  readonly socketDir?: string;
  /** Observe credential-checked public frames only. */
  readonly observeFrame?: (frame: Uint8Array) => void;
  readonly receiptTimeoutMs?: number;
}

export interface OsLocalTransport extends AddressableIpcTransport {
  connect(endpoint: IpcEndpointInfo, options?: OsLocalConnectOptions): Promise<IpcClientTransport>;
  bindAuthority(
    resolve: SessionResolver, verifyHuman: BoundHumanVerifier | undefined,
    liveBearers: () => Iterable<string>, durableDigests?: ReadonlySet<string>,
  ): void;
}

export interface OsLocalConnectOptions {
  /** Private proof of a registered host integration. */
  readonly hostProof?: string;
  /** Legacy non-secret reference. It does not authenticate an OS connection. */
  readonly hostEvidence?: string;
  readonly privateDescriptor?: (pair: RunHandoff) => Promise<void>;
  readonly verifyPrivateDescriptor?: () => boolean;
}

function invalid(): never { throw new Error("invalid local control message"); }

function frameLane(lane: number, payload: Uint8Array): Uint8Array {
  const limit = lane === PUBLIC ? MAX_IPC_PAYLOAD_BYTES + 4 : PRIVATE_LIMIT;
  if (payload.length < 1 || payload.length > limit) invalid();
  const out = new Uint8Array(HEADER + payload.length);
  out[0] = lane;
  new DataView(out.buffer).setUint32(1, payload.length);
  out.set(payload, HEADER);
  return out;
}

class LaneReader {
  private readonly header = new Uint8Array(HEADER);
  private offset = 0;
  private body: Uint8Array | undefined;

  push(chunk: Uint8Array, route: (lane: number, payload: Uint8Array) => void): void {
    let cursor = 0;
    while (cursor < chunk.length) {
      const target = this.body ?? this.header;
      const take = Math.min(target.length - this.offset, chunk.length - cursor);
      target.set(chunk.subarray(cursor, cursor + take), this.offset);
      cursor += take;
      this.offset += take;
      if (this.offset < target.length) continue;
      this.offset = 0;
      if (this.body) {
        this.body = undefined;
        route(this.header[0]!, target);
      } else {
        const lane = this.header[0];
        if (lane !== PUBLIC && lane !== PRIVATE) invalid();
        const length = new DataView(this.header.buffer).getUint32(1);
        if (length === 0 || length > (lane === PUBLIC ? MAX_IPC_PAYLOAD_BYTES + 4 : PRIVATE_LIMIT)) invalid();
        this.body = new Uint8Array(length);
      }
    }
  }
}

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}

function shape(value: Record<string, unknown>, allowed: readonly string[]): void {
  if (Object.keys(value).some((key) => !allowed.includes(key))) invalid();
}

function correlation(value: unknown): string {
  if (typeof value !== "string" || !CORRELATION.test(value)) invalid();
  return value;
}

function presentationFrom(value: unknown): IpcPresentation {
  const data = record(value);
  shape(data, ["runCapability", "childCredential", "humanEvidence", "hostEvidence"]);
  for (const entry of Object.values(data)) if (typeof entry !== "string" || !entry.length || entry.length > 4096) invalid();
  return data;
}

function handoffFrom(value: unknown): RunHandoff {
  const pair = record(value);
  shape(pair, ["runId", "runCapability"]);
  if (!isRunId(pair.runId) || typeof pair.runCapability !== "string" ||
      !/^[a-f0-9]{64}$/.test(pair.runCapability)) invalid();
  return { runId: pair.runId, runCapability: pair.runCapability };
}

// Inspect decoded strings and keys as well as literal wire bytes. JSON escapes
// must not let a known bearer cross either direction of the public lane.
function containsBearer(value: unknown, bearers: Iterable<string>, digests?: ReadonlySet<string>): boolean {
  const secrets = [...new Set(bearers)].filter(Boolean);
  if (!secrets.length && !digests?.size) return false;
  const values = [value];
  while (values.length > 0) {
    const item = values.pop();
    if (typeof item === "string") {
      if (secrets.some((secret) => item.includes(secret))) return true;
      // An earlier supervisor persisted only digests. Match the 32-byte
      // lowercase hex tokens even when embedded in a longer string.
      if (digests?.size) {
        for (const [hex] of item.matchAll(/[0-9a-f]{64,}/g)) {
          for (let start = 0; start + 64 <= hex.length; start++) {
            const candidate = createHash("sha256").update(hex.slice(start, start + 64)).digest("hex");
            if (digests.has(candidate)) return true;
          }
        }
      }
    } else if (Array.isArray(item)) {
      for (const child of item) values.push(child);
    } else if (item !== null && typeof item === "object") {
      for (const [key, child] of Object.entries(item)) values.push(key, child);
    }
  }
  return false;
}

function refusal(id: string, code: string): IpcReply {
  return { protocol: IPC_PROTOCOL, id, ok: false, error: {
    code, message: code, remediation: "use the verified private control channel for authority", retriable: false,
  } };
}

function defaultAddress(config: OsLocalTransportConfig): string {
  if (config.address) return config.address;
  const id = randomUUID();
  if (process.platform === "win32") return "\\\\.\\pipe\\afw-ctl-" + id;
  const directory = config.socketDir ?? join(resolveWorkRoot().workRoot, "control", "s");
  return join(directory, id.slice(0, 16) + ".sock");
}

type Receipt = { readonly stage: "probe" | "handoff"; readonly nonce: string; complete(ok: boolean): void };

let localEndpoint: LocalEndpoint | undefined;
function endpoint(): LocalEndpoint {
  if (localEndpoint) return localEndpoint;
  if (process.platform === "win32") localEndpoint = windowsEndpoint();
  else if (process.platform === "linux") localEndpoint = linuxEndpoint();
  else throw new Error("local control peer verification is unavailable on this platform");
  return localEndpoint;
}

function writePrivate(stream: LocalStream, value: unknown): void {
  stream.write(frameLane(PRIVATE, Buffer.from(JSON.stringify(value))));
}

export function createOsLocalTransport(config: OsLocalTransportConfig = {}): OsLocalTransport {
  let authority: Parameters<OsLocalTransport["bindAuthority"]> | undefined;
  let stopListening: (() => void) | undefined;
  const streams = new Set<LocalStream>();
  const connectedProofs = new Map<LocalStream, string>();
  const clientBearers = new Set<string>();

  function* liveBearers(presentation: IpcPresentation): Iterable<string> {
    yield* authority?.[2]() ?? [];
    yield* connectedProofs.values();
    yield* Object.values(presentation);
  }

  function serve(stream: LocalStream, handler: IpcRequestHandler, authenticate: ServerAuthenticator): void {
    if (streams.size >= MAX_CONNECTIONS) { stream.close(); return; }
    streams.add(stream);
    const base: VerifiedLocalPeer = Object.freeze({ ...stream.peer, connectionId: randomUUID() });
    const reader = new LaneReader();
    const pending = new Map<string, IpcPresentation>();
    const active = new Set<string>();
    const receipts = new Map<string, Receipt>();
    const abort = new AbortController();
    const deadline = setTimeout(() => stream.close(), HANDSHAKE_TIMEOUT);
    let peer: IpcPeerIdentity | undefined;
    let hasDescriptor = false;

    function ask(id: string, stage: Receipt["stage"], pair?: RunHandoff): Promise<boolean> {
      if (stream.closed) return Promise.resolve(false);
      return new Promise<boolean>((resolve) => {
        const nonce = randomUUID();
        const timer = setTimeout(() => finish(false), config.receiptTimeoutMs ?? DEFAULT_RECEIPT_TIMEOUT);
        function finish(ok: boolean): void {
          clearTimeout(timer);
          receipts.delete(id);
          resolve(ok);
        }
        receipts.set(id, { stage, nonce, complete: finish });
        try { writePrivate(stream, { t: stage, id, nonce, ...(pair ? { pair } : {}) }); }
        catch { finish(false); }
      });
    }

    async function dispatch(payload: Uint8Array, id: string, presentation: IpcPresentation, verified: IpcPeerIdentity) {
      let blocked = false;
      function writePublic(bytes: Uint8Array, terminal: boolean): void {
        if (stream.closed) return;
        blocked ||= containsBearer(decodeIpcFrame(bytes), liveBearers(presentation), authority?.[3]);
        if (blocked && !terminal) return;
        if (blocked) bytes = encodeIpcFrame(refusal(id, "credential-bearing-frame"));
        config.observeFrame?.(bytes);
        stream.write(frameLane(PUBLIC, bytes));
      }

      try {
        writePublic(await serveFramedRequest(payload, {
          peer: verified, presentation, authenticate, signal: abort.signal,
          send: async (bytes) => writePublic(bytes, false),
          prepareHandoff: async () => {
            if (!hasDescriptor || !(await ask(id, "probe"))) return undefined;
            return {
              async deliver(pair) {
                if (!(await ask(id, "handoff", pair))) throw new Error("private handoff was not acknowledged");
              },
            };
          },
        }, handler), true);
      } catch {
        stream.close();
      } finally {
        active.delete(id);
      }
    }

    stream.start((chunk) => reader.push(chunk, (lane, payload) => {
      if (stream.closed) return;
      if (lane === PUBLIC) {
        const frame = decodeIpcFrame(payload);
        const id = correlation(frame.id);
        const presentation = pending.get(id);
        if (!peer || !("op" in frame) || !presentation || active.has(id)) invalid();
        pending.delete(id);
        if (containsBearer(frame, liveBearers(presentation), authority?.[3])) {
          stream.write(frameLane(PUBLIC, encodeIpcFrame(refusal(id, "credential-bearing-frame"))));
          return;
        }
        config.observeFrame?.(payload);
        active.add(id);
        void dispatch(payload, id, presentation, peer);
        return;
      }

      const msg = record(JSON.parse(decoder.decode(payload)));
      if (msg.t === "connect") {
        shape(msg, ["t", "proof", "descriptor"]);
        if (peer || typeof msg.descriptor !== "boolean" ||
            (msg.proof !== undefined && (typeof msg.proof !== "string" || !msg.proof.length || msg.proof.length > 4096))) invalid();
        hasDescriptor = msg.descriptor;
        const session = authority?.[0](base, msg.proof as string | undefined);
        if (session && typeof msg.proof === "string") connectedProofs.set(stream, msg.proof);
        const human = authority?.[1];
        peer = {
          ...base,
          ...(session ? { session } : {}),
          ...(human ? { verifyHuman: (...args) => human(base, ...args) } : {}),
        };
        clearTimeout(deadline);
        writePrivate(stream, { t: "connected" });
      } else if (peer && msg.t === "pres") {
        shape(msg, ["t", "id", "presentation"]);
        const id = correlation(msg.id);
        if (pending.size + active.size >= MAX_IN_FLIGHT || active.has(id) || pending.has(id)) invalid();
        const presentation = presentationFrom(msg.presentation);
        pending.set(id, presentation);
      } else if (peer && msg.t === "receipt") {
        shape(msg, ["t", "id", "nonce", "stage", "ok"]);
        const receipt = receipts.get(correlation(msg.id));
        if ((msg.stage !== "probe" && msg.stage !== "handoff") || typeof msg.ok !== "boolean") invalid();
        const nonce = correlation(msg.nonce);
        // A receipt arriving just after its deadline cannot authorize dispatch.
        if (receipt && receipt.nonce === nonce && receipt.stage === msg.stage) receipt.complete(msg.ok);
      } else invalid();
    }), () => {
      clearTimeout(deadline);
      streams.delete(stream);
      connectedProofs.delete(stream);
      pending.clear();
      for (const receipt of receipts.values()) receipt.complete(false);
      abort.abort();
    });
  }

  return {
    kind: "os-local",

    bindAuthority(...binding) {
      if (authority || stopListening) throw new Error("local control authority is already bound");
      authority = binding;
    },

    async listen(handler, authenticate): Promise<IpcEndpointInfo> {
      if (!authenticate || stopListening) throw new Error("local control listener cannot start");
      const address = defaultAddress(config);
      stopListening = endpoint().listen(address, (stream) => serve(stream, handler, authenticate));
      return { address };
    },

    async connect(info, options: OsLocalConnectOptions = {}): Promise<IpcClientTransport> {
      const stream = await endpoint().connect(info.address);
      streams.add(stream);
      if (options.hostProof) clientBearers.add(options.hostProof);
      const reader = new LaneReader();
      const descriptor = options.privateDescriptor;
      const pending = new Map<string, {
        readonly localId: string;
        readonly onProgress: ((notification: IpcNotification) => void) | undefined;
        resolve(reply: IpcReply): void;
        reject(error: unknown): void;
      }>();
      const localIds = new Set<string>();
      const ready = Promise.withResolvers<void>();
      let connected = false;
      const deadline = setTimeout(() => stream.close(), HANDSHAKE_TIMEOUT);

      stream.start((chunk) => reader.push(chunk, (lane, payload) => {
        if (stream.closed) return;
        if (lane === PUBLIC) {
          const frame = decodeIpcFrame(payload);
          if (!connected || "op" in frame || containsBearer(frame, clientBearers)) invalid();
          const id = correlation(frame.id);
          const request = pending.get(id);
          if (!request) invalid();
          config.observeFrame?.(payload);
          if ("kind" in frame) request.onProgress?.({ ...frame, id: request.localId });
          else {
            pending.delete(id);
            localIds.delete(request.localId);
            request.resolve({ ...frame, id: request.localId });
          }
          return;
        }
        const msg = record(JSON.parse(decoder.decode(payload)));
        if (msg.t === "connected" && !connected) {
          shape(msg, ["t"]);
          connected = true;
          clearTimeout(deadline);
          ready.resolve();
          return;
        }
        if (!connected || (msg.t !== "probe" && msg.t !== "handoff")) invalid();
        const stage = msg.t;
        shape(msg, stage === "probe" ? ["t", "id", "nonce"] : ["t", "id", "nonce", "pair"]);
        const id = correlation(msg.id);
        const nonce = correlation(msg.nonce);
        if (!pending.has(id)) invalid();
        const pair = stage === "handoff" ? handoffFrom(msg.pair) : undefined;
        if (pair) clientBearers.add(pair.runCapability);
        void (async () => {
          let ok = false;
          try {
            if (descriptor && (options.verifyPrivateDescriptor?.() ?? true)) {
              if (pair) await descriptor(pair);
              ok = true;
            }
          } catch { /* a failed recipient must refuse delivery */ }
          if (!stream.closed && pending.has(id)) {
            try { writePrivate(stream, { t: "receipt", id, nonce, stage, ok }); }
            catch { stream.close(); }
          }
        })();
      }), () => {
        streams.delete(stream);
        clearTimeout(deadline);
        const error = new Error("control connection is closed");
        if (!connected) ready.reject(error);
        for (const entry of pending.values()) entry.reject(error);
        pending.clear();
        localIds.clear();
      });
      try {
        writePrivate(stream, {
          t: "connect", descriptor: Boolean(descriptor),
          ...(options.hostProof ? { proof: options.hostProof } : {}),
        });
      } catch {
        stream.close();
      }
      await ready.promise;

      return {
        async connect() { if (stream.closed) throw new Error("control connection is closed"); },
        async request(message, presentation, onProgress) {
          if (stream.closed || pending.size >= MAX_IN_FLIGHT || !message.id.trim() || localIds.has(message.id)) {
            throw new Error("control request cannot be started");
          }
          presentationFrom(presentation);
          for (const bearer of Object.values(presentation)) if (bearer) clientBearers.add(bearer);
          if (containsBearer(message, clientBearers)) return refusal(message.id, "credential-bearing-frame");
          const id = randomUUID();
          const frame = encodeIpcFrame({ ...message, id });
          const reply = Promise.withResolvers<IpcReply>();
          localIds.add(message.id);
          pending.set(id, { ...reply, localId: message.id, onProgress });
          try {
            writePrivate(stream, { t: "pres", id, presentation });
            config.observeFrame?.(frame);
            stream.write(frameLane(PUBLIC, frame));
          } catch {
            stream.close();
          }
          return reply.promise;
        },
        async close() { stream.close(); },
      };
    },

    async close() {
      stopListening?.();
      stopListening = undefined;
      for (const stream of streams) stream.close();
      clientBearers.clear();
    },
  };
}
