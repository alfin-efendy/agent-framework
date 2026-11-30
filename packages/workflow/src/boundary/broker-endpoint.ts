import { WorkerBroker, type BrokerAuthority, type BrokeredCallbackKind, type BrokeredToolDescriptor } from "../contracts/broker.ts";
import { grantCanonicalString } from "../permissions/grant.ts";

export interface PerWorkerBrokerConfig {
  readonly authority: BrokerAuthority;
  readonly callbacks: readonly BrokeredCallbackKind[];
}
/** The connection's actual remote address is supplied by the listener. Resolving
 * its OS principal to the assigned worker is the runner backend's responsibility. */
export interface BrokerPeer { readonly address: string; readonly port: number }
const leases = new WeakMap<object, { owner: BrokerAuthority; endpoint: string; claimed: boolean; closed: boolean; stop(): void }>();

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
            request.headers.has("origin") || new URL(request.url).pathname !== "/") return new Response(null, { status: 403 });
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
    this.broker = new WorkerBroker(this.endpoint, owner, config.callbacks, authenticate);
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
