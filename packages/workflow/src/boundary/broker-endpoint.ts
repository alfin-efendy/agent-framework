import { WorkerBroker, type BrokerAuthority, type BrokeredCallbackKind, type BrokeredMount, type BrokeredToolDescriptor } from "../contracts/broker.ts";
import { grantCanonicalString } from "../permissions/grant.ts";

export interface PerWorkerBrokerConfig {
  readonly authority: BrokerAuthority;
  readonly callbacks: readonly BrokeredCallbackKind[];
}
/** The connection's actual remote address is supplied by the listener. Resolving
 * its OS principal to the assigned worker is the runner backend's responsibility. */
export interface BrokerPeer { readonly address: string; readonly port: number }
const leases = new WeakMap<object, { owner: BrokerAuthority; endpoint: string; claimed: boolean; closed: boolean; stop(): void }>();

// ---- The endpoint's own refusal record (the injection-scope instrument reads it) ----------

/**
 * The `tools/call` requests a worker broker endpoint REFUSED for one tool, by cause: the tool
 * is not mounted on that broker (an authenticated owner connection); the connection
 * authenticated as this worker but for another (superseded) run, step or attempt; the
 * connection authenticated as another worker. Unauthenticated requests and a grant-only
 * mismatch are refused too but are none of these causes, so they are not counted here.
 */
export interface BrokerEndpointRefusals {
  readonly unmounted: number;
  readonly foreignAttempt: number;
  readonly foreignWorker: number;
}
type RefusalCause = keyof BrokerEndpointRefusals;
/** Per endpoint (its loopback host:port, a fresh record per endpoint created there), per tool. */
const refusalRecords = new Map<string, Map<string, Record<RefusalCause, number>>>();

function recordRefusal(endpoint: string, tool: string, cause: RefusalCause): void {
  const record = refusalRecords.get(endpoint);
  if (!record) return;
  const counts = record.get(tool) ?? { unmounted: 0, foreignAttempt: 0, foreignWorker: 0 };
  counts[cause]++;
  record.set(tool, counts);
}

/** Why an authenticated authority is not this broker's own (undefined: it is, or the cause is none of the recorded ones). */
function foreignCause(owner: BrokerAuthority, authority: BrokerAuthority): RefusalCause | undefined {
  if (authority.workerId !== owner.workerId) return "foreignWorker";
  if (authority.runId !== owner.runId || authority.stepId !== owner.stepId || authority.attemptId !== owner.attemptId) return "foreignAttempt";
  return undefined;
}

/**
 * INTERNAL reader (no barrel exports it) until the contract fixes `BrokerRefusalLedger`
 * (round 23): the refused `tools/call` count of `tool` at a worker broker endpoint this
 * process created, by cause. An endpoint this process never created is refused, never read
 * as "no refusal".
 */
export function readBrokerEndpointRefusals(endpoint: string, tool: string): BrokerEndpointRefusals {
  const record = refusalRecords.get(endpoint);
  if (!record) throw new Error("No worker broker endpoint of this process records refusals at that address");
  const counts = record.get(tool);
  return Object.freeze({ unmounted: counts?.unmounted ?? 0, foreignAttempt: counts?.foreignAttempt ?? 0, foreignWorker: counts?.foreignWorker ?? 0 });
}

/**
 * The endpoint's worker broker, which also knows what is mounted on it (every mount goes
 * through this instance) so a refused call of an unmounted tool is told apart from a mounted
 * tool's own failure; it records each refusal by cause.
 */
class RecordedWorkerBroker<Connection> extends WorkerBroker<Connection> {
  readonly #mounted = new Map<string, object>();
  readonly #owner: BrokerAuthority;
  readonly #identify: (connection: Connection) => BrokerAuthority | undefined;

  constructor(endpoint: string, owner: BrokerAuthority, callbacks: readonly BrokeredCallbackKind[],
    authenticate: (connection: Connection) => BrokerAuthority | undefined) {
    super(endpoint, owner, callbacks, authenticate);
    this.#owner = owner;
    this.#identify = authenticate;
  }

  override async mount(descriptor: BrokeredToolDescriptor): Promise<BrokeredMount> {
    const mount = await super.mount(descriptor);
    const token = {};
    this.#mounted.set(mount.name, token);
    return { ...mount, unmount: async () => {
      await mount.unmount();
      if (this.#mounted.get(mount.name) === token) this.#mounted.delete(mount.name);
    } };
  }

  override async invoke(connection: Connection, name: string, input: unknown): Promise<unknown> {
    const mounted = this.#mounted.has(name);
    try { return await super.invoke(connection, name, input); }
    catch (error) {
      const authority = this.#identify(connection);
      const cause = authority && (foreignCause(this.#owner, authority) ?? (mounted ? undefined : "unmounted"));
      if (cause) recordRefusal(this.endpoint, name, cause);
      throw error;
    }
  }

  override close(): void {
    super.close();
    this.#mounted.clear();
  }
}

export class PerWorkerBrokerEndpoint<Connection> {
  readonly endpoint: string;
  readonly workerId: string;
  readonly broker: WorkerBroker<Connection>;

  constructor(config: PerWorkerBrokerConfig, authenticate: (connection: Connection) => BrokerAuthority | undefined,
    networkConnection?: (peer: BrokerPeer) => Connection | undefined) {
    const owner = structuredClone(config.authority);
    this.workerId = owner.workerId;
    const server = Bun.serve({
      hostname: "127.0.0.1", port: 0, maxRequestBodySize: 1024 * 1024,
      fetch: async (request, listener) => {
        const remote = listener.requestIP(request);
        const connection = remote && networkConnection?.({ address: remote.address, port: remote.port });
        const auth = connection == null ? undefined : authenticate(connection);
        if (!auth || !sameOwner(owner, auth) || connection == null || request.headers.get("host") !== this.endpoint ||
            request.headers.has("origin") || new URL(request.url).pathname !== "/") {
          // A tool call from a connection that authenticated as another worker or another
          // attempt is recorded by cause before the 403 (its body is read for the tool name only).
          const cause = auth && connection != null ? foreignCause(owner, auth) : undefined;
          if (cause && request.method === "POST") {
            const frame = await request.json().catch(() => undefined) as { method?: unknown; params?: { name?: unknown } } | undefined;
            if (frame?.method === "tools/call" && typeof frame.params?.name === "string") recordRefusal(this.endpoint, frame.params.name, cause);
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
          case "tools/list": return reply({ tools: this.broker.list(connection) });
          case "tools/call": {
            try {
              if (typeof frame.params?.name !== "string") return error(-32602, "Missing broker tool name");
              const result = await this.invoke(connection, frame.params.name, frame.params.arguments);
              return reply({ content: [{ type: "text", text: JSON.stringify(result) ?? "" }] });
            } catch { return error(-32602, "Broker invocation denied"); }
          }
          default: return error(-32601, "Unknown broker method");
        }
      },
    });
    this.endpoint = server.url.host;
    refusalRecords.set(this.endpoint, new Map());
    this.broker = new RecordedWorkerBroker(this.endpoint, owner, config.callbacks, authenticate);
    leases.set(this, { owner, endpoint: server.url.host, claimed: false, closed: false, stop: () => {
      this.broker.close();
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
function sameOwner(a: BrokerAuthority, b: BrokerAuthority): boolean {
  return a.workerId === b.workerId && a.runId === b.runId && a.stepId === b.stepId && a.attemptId === b.attemptId &&
    grantCanonicalString(a.grant) === grantCanonicalString(b.grant);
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
