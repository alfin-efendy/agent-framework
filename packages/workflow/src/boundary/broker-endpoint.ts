import { WorkerBroker, type BrokerAuthority, type BrokeredCallbackKind, type BrokeredToolDescriptor, type BrokerToolObserver } from "../contracts/broker.ts";
import { grantCanonicalString } from "../permissions/grant.ts";

export interface PerWorkerBrokerConfig {
  readonly authority: BrokerAuthority;
  readonly callbacks: readonly BrokeredCallbackKind[];
  /**
   * The supervisor observer's capability over this broker's own records (contract
   * `BrokerToolObserver`: per tool the refused calls by cause, and the mount history with the
   * calls the broker authenticated and ADMITTED). Handed only to this trusted callback, never to
   * the worker transport. Every refusal the endpoint answers — a 403 for a foreign or superseded
   * authority, a refused `tools/call` — is counted exactly once as a refusal and never as an
   * admitted call; an admitted `tools/call` is counted exactly once, over the network or direct.
   */
  readonly observeRefusals?: (observer: BrokerToolObserver) => void;
}
/** The connection's actual remote address is supplied by the listener. Resolving
 * its OS principal to the assigned worker is the runner backend's responsibility. */
export interface BrokerPeer { readonly address: string; readonly port: number }
const leases = new WeakMap<object, { owner: BrokerAuthority; endpoint: string; claimed: boolean; closed: boolean; stop(): void }>();

/** How many times the ephemeral loopback listen is attempted before the endpoint is refused. */
export const BROKER_LISTEN_ATTEMPTS = 5;
/** Milliseconds the constructing thread yields between two listen attempts (at most 100 ms in all). */
export const BROKER_LISTEN_RETRY_MS = 25;

/**
 * The worker's loopback broker listener could not be started: every one of `attempts` listens on
 * 127.0.0.1 with an OS-chosen port failed. `code` is the underlying error's code (the runtime
 * reports ANY failed listen as EADDRINUSE, even with no port requested, so it is carried, never
 * restated as "port in use"). Nothing falls back to another interface or a fixed port.
 */
export class BrokerListenerUnavailable extends Error {
  override readonly name = "BrokerListenerUnavailable";
  constructor(readonly attempts: number, readonly code: string | undefined, cause: unknown) {
    super("The loopback broker listener (127.0.0.1, an OS-chosen port) could not be started after " + attempts +
      " attempts" + (code ? "; the last listen failed with " + code : ""), { cause });
  }
}

type LoopbackServeOptions = Parameters<typeof Bun.serve>[0] & { readonly hostname: "127.0.0.1"; readonly port: 0 };
type LoopbackListen = (options: LoopbackServeOptions) => { readonly url: URL; stop(closeActiveConnections?: boolean): unknown };
const nativeListen: LoopbackListen = (options) => Bun.serve(options);
let listen: LoopbackListen = nativeListen;

/**
 * TEST SEAM (never on a barrel): run `body` — synchronously — with `seam` standing in for the
 * runtime's listen, so the bounded retry is observable. The endpoint still asks for 127.0.0.1 on
 * an OS-chosen port and refuses any listener that is not on 127.0.0.1 with a real port.
 */
export function withLoopbackListen<T>(seam: LoopbackListen, body: () => T): T {
  const previous = listen;
  listen = seam;
  try { return body(); } finally { listen = previous; }
}

/**
 * Listen on loopback with an OS-chosen port: a failed listen (transient under load: the host may
 * refuse an ephemeral listen) is retried up to `BROKER_LISTEN_ATTEMPTS` times in all, the thread
 * yielding `BROKER_LISTEN_RETRY_MS` between attempts; then `BrokerListenerUnavailable`.
 */
function listenOnLoopback(options: LoopbackServeOptions): ReturnType<LoopbackListen> {
  let last: unknown;
  for (let attempt = 1; attempt <= BROKER_LISTEN_ATTEMPTS; attempt++) {
    if (attempt > 1) Bun.sleepSync(BROKER_LISTEN_RETRY_MS);
    let server: ReturnType<LoopbackListen>;
    try { server = listen(options); } catch (error) { last = error; continue; }
    if (server.url.hostname !== "127.0.0.1" || !/^[1-9][0-9]*$/.test(server.url.port)) {
      try { void server.stop(true); } catch { /* not a listener we keep */ }
      throw new Error("The broker listener is not on 127.0.0.1 with an OS-chosen port");
    }
    return server;
  }
  const code = (last as { code?: unknown } | undefined)?.code;
  throw new BrokerListenerUnavailable(BROKER_LISTEN_ATTEMPTS, typeof code === "string" ? code : undefined, last);
}

export class PerWorkerBrokerEndpoint<Connection> {
  readonly endpoint: string;
  readonly workerId: string;
  /**
   * The contract broker this endpoint was constructed with, fixed for its lifetime: a
   * non-writable, non-configurable own property (assigning, redefining or deleting it throws in
   * strict code). The listener, the lease's stop and every method use that same broker, never
   * whatever a field names later.
   */
  declare readonly broker: WorkerBroker<Connection>;

  constructor(config: PerWorkerBrokerConfig, authenticate: (connection: Connection) => BrokerAuthority | undefined,
    networkConnection?: (peer: BrokerPeer) => Connection | undefined) {
    const owner = structuredClone(config.authority);
    this.workerId = owner.workerId;
    // Assigned right after the listen, in this same synchronous turn: no request is served before.
    let broker!: WorkerBroker<Connection>;
    let host!: string;
    const server = listenOnLoopback({
      hostname: "127.0.0.1", port: 0, maxRequestBodySize: 1024 * 1024,
      fetch: async (request, listener) => {
        const remote = listener.requestIP(request);
        const connection = remote && networkConnection?.({ address: remote.address, port: remote.port });
        const auth = connection == null ? undefined : authenticate(connection);
        if (!auth || !sameOwner(owner, auth) || connection == null || request.headers.get("host") !== host ||
            request.headers.has("origin") || new URL(request.url).pathname !== "/") {
          // A tool call from a connection that authenticated as another worker, another attempt
          // or a superseded attempt of this worker is classified and counted ONCE by the
          // contract's broker (its authority check refuses before any tool is looked up); the
          // body is read for the tool name only. Nothing else answered 403 is a recorded cause.
          if (auth && connection != null && foreignAuthority(owner, auth) && request.method === "POST") {
            const frame = await request.json().catch(() => undefined) as { method?: unknown; params?: { name?: unknown } } | undefined;
            if (frame?.method === "tools/call" && typeof frame.params?.name === "string") {
              await broker.invoke(connection, frame.params.name, undefined).catch(() => undefined);
            }
          }
          return new Response(null, { status: 403 });
        }
        if (request.method !== "POST") return new Response(null, { status: 405 });
        const frame = await request.json().catch(() => undefined) as {
          jsonrpc?: unknown; method?: unknown; id?: unknown; params?: { name?: unknown; arguments?: unknown };
        } | undefined;
        if (!frame || frame.jsonrpc !== "2.0" || typeof frame.method !== "string") return new Response(null, { status: 400 });
        if (frame.id === undefined) return new Response(null, { status: 202 });
        if (typeof frame.id !== "string" && typeof frame.id !== "number") return new Response(null, { status: 400 });
        const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: frame.id, result });
        const error = (code: number, message: string) => Response.json({ jsonrpc: "2.0", id: frame.id, error: { code, message } });
        switch (frame.method) {
          case "initialize": return reply({ protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "afw", version: "1" } });
          case "ping": return reply({});
          case "tools/list": return reply({ tools: broker.list(connection) });
          case "tools/call": {
            try {
              if (typeof frame.params?.name !== "string") return error(-32602, "Missing broker tool name");
              const result = await broker.invoke(connection, frame.params.name, frame.params.arguments);
              return reply({ content: [{ type: "text", text: JSON.stringify(result) ?? "" }] });
            } catch { return error(-32602, "Broker invocation denied"); }
          }
          default: return error(-32601, "Unknown broker method");
        }
      },
    });
    host = server.url.host;
    this.endpoint = host;
    broker = new WorkerBroker(host, owner, config.callbacks, authenticate, config.observeRefusals);
    Object.defineProperty(this, "broker", { value: broker, enumerable: true, writable: false, configurable: false });
    // The lease stops the broker constructed here (and its listener), whatever any field says.
    leases.set(this, { owner, endpoint: host, claimed: false, closed: false, stop: () => {
      broker.close();
      void server.stop(true);
    } });
  }
  permittedCallbacks() { return this.broker.permittedCallbacks(); }
  mount(descriptor: BrokeredToolDescriptor) { return this.broker.mount(descriptor); }
  invoke(connection: Connection, name: string, input: unknown) { return this.broker.invoke(connection, name, input); }
  close(): void {
    const lease = leases.get(this)!;
    if (lease.closed) return;
    if (lease.claimed) throw new Error("The confined worker owns this broker lease");
    if (!lease.closed) { lease.closed = true; lease.stop(); }
  }
}
/** The broker's own live authority. A superseded credential is never the owner, even for the original attempt. */
function sameOwner(a: BrokerAuthority, b: BrokerAuthority): boolean {
  return !b.superseded && a.workerId === b.workerId && a.runId === b.runId && a.stepId === b.stepId && a.attemptId === b.attemptId &&
    grantCanonicalString(a.grant) === grantCanonicalString(b.grant);
}
/** Another worker, another run, step or attempt, or a superseded credential: the contract's recorded refusal causes. */
function foreignAuthority(owner: BrokerAuthority, authority: BrokerAuthority): boolean {
  return authority.superseded === true || authority.workerId !== owner.workerId || authority.runId !== owner.runId ||
    authority.stepId !== owner.stepId || authority.attemptId !== owner.attemptId;
}
export interface BrokerLease { readonly endpoint: string }
/** Transfer an actual listening socket to this launch until the worker is fenced. */
export function claimWorkerBroker(broker: BrokerLease | undefined, owner: BrokerAuthority, expected: string): () => void {
  const lease = broker && leases.get(broker);
  if (!lease || lease.closed || lease.claimed || broker?.endpoint !== expected || lease.endpoint !== expected ||
      !/^127\.0\.0\.1:[1-9][0-9]*$/.test(expected) || !sameOwner(lease.owner, owner)) {
    throw new Error("A live loopback broker listener owned by this exact attempt is required");
  }
  lease.claimed = true;
  return () => { if (!lease.closed) { lease.stop(); lease.closed = true; } };
}
export function allocatePerWorkerBrokers<Connection>(workers: readonly (PerWorkerBrokerConfig & {
  authenticate(connection: Connection): BrokerAuthority | undefined;
  networkConnection?(peer: BrokerPeer): Connection | undefined;
})[]) {
  const brokers: PerWorkerBrokerEndpoint<Connection>[] = [];
  try {
    for (const worker of workers) brokers.push(new PerWorkerBrokerEndpoint(worker, worker.authenticate, worker.networkConnection));
    return brokers;
  } catch (err) {
    for (const broker of brokers) broker.close();
    throw err;
  }
}
